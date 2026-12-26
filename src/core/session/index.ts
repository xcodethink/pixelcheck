/**
 * Browser sessions: a browser that stays open between tool calls, by name.
 *
 * `browserSessions()` is the registry of this process, with a real browser
 * behind it. Nothing is started, and no file is written, until a session is
 * opened.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { pixelcheckHome } from "../home-dir.js";
import { getLogger } from "../logger.js";
import { policyFromEnv } from "../net-guard/policy.js";
import { HANDOFF_TIMES, whyNoWindow } from "./handoff.js";
import { launchSessionBrowser } from "./launch.js";
import { isUsableName } from "./options.js";
import { SessionRecords } from "./records.js";
import { BrowserSessionRegistry } from "./registry.js";
import { TURN_WAIT_MS } from "./turns.js";

export { SessionArgumentError, SessionError, type SessionErrorCode, type SessionNotice } from "./errors.js";
export { noPage, type HandoffState, type SessionLease } from "./browser-session.js";
export { checkLocale, checkTimezone } from "./options.js";
export { checkSites, MAX_SITES, SiteScope } from "./site-scope.js";
export type { SessionOptions, SessionPersona, SessionSettings, Viewport } from "./options.js";
export { DONE_TAB } from "./handoff.js";
export type { BrowserSessionRegistry, HandedOver, SessionInfo, SessionUse } from "./registry.js";

const log = getLogger("session");

const DEFAULT_MAX_SESSIONS = 3;
const DEFAULT_IDLE_MINUTES = 30;
/** Sessions on the whole machine, unless one process is allowed more. */
const MAX_ON_MACHINE = 6;
/** The longest a session can be set to stay open unused. */
const MAX_IDLE_MINUTES = 24 * 60;

/** The settings the environment has for sessions. */
interface SessionEnv {
  PIXELCHECK_MAX_SESSIONS?: string;
  PIXELCHECK_SESSION_IDLE_MINUTES?: string;
}

function sessionEnv(): SessionEnv {
  return {
    PIXELCHECK_MAX_SESSIONS: process.env.PIXELCHECK_MAX_SESSIONS,
    PIXELCHECK_SESSION_IDLE_MINUTES: process.env.PIXELCHECK_SESSION_IDLE_MINUTES,
  };
}

/** A positive number from the environment, or `fallback` when it is not set or not usable. */
function setting(name: keyof SessionEnv, fallback: number, max: number, env: SessionEnv): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (Number.isFinite(value) && value > 0) return Math.min(value, max);
  log.warn({ setting: name, value: raw, used: fallback }, "not a positive number; the default is used");
  return fallback;
}

/** The limits the environment sets. */
export function sessionLimits(env: SessionEnv = sessionEnv()): { maxSessions: number; maxOnMachine: number; idleMs: number } {
  const maxSessions = Math.max(1, Math.floor(setting("PIXELCHECK_MAX_SESSIONS", DEFAULT_MAX_SESSIONS, 100, env)));
  const idleMs = Math.round(setting("PIXELCHECK_SESSION_IDLE_MINUTES", DEFAULT_IDLE_MINUTES, MAX_IDLE_MINUTES, env) * 60_000);
  return { maxSessions, maxOnMachine: Math.max(MAX_ON_MACHINE, maxSessions), idleMs };
}

function profilesDir(): string {
  return path.join(pixelcheckHome(), "profiles");
}

/** The names of the saved profiles, in alphabetical order. */
export function savedProfiles(): string[] {
  try {
    return fs
      .readdirSync(profilesDir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isUsableName(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function sessionRecords(): SessionRecords {
  return new SessionRecords(path.join(pixelcheckHome(), "run"));
}

let registry: BrowserSessionRegistry | undefined;

/** The sessions of this process. */
export function browserSessions(): BrowserSessionRegistry {
  if (!registry) {
    registry = new BrowserSessionRegistry({
      ...sessionLimits(),
      launch: launchSessionBrowser,
      records: sessionRecords(),
      policy: policyFromEnv,
      profileDir: (profile) => path.join(profilesDir(), profile),
      turnWaitMs: TURN_WAIT_MS,
      handoff: HANDOFF_TIMES,
      whyNoWindow,
    });
    // Playwright kills a browser that is still open when the process ends.
    process.on("exit", () => registry?.forgetRecords());
  }
  return registry;
}

/** Close all sessions of this process, if it has any. */
export async function stopBrowserSessions(graceMs: number): Promise<void> {
  await registry?.stop(graceMs);
}

/** End the browsers that killed processes left behind. For a server's start. */
export async function sweepAbandonedSessions(): Promise<void> {
  try {
    await sessionRecords().sweep();
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not look for sessions of killed processes");
  }
}
