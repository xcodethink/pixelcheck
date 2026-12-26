/**
 * Audits the AI that called PixelCheck does itself, without a model key.
 *
 * The AI asks for one, walks the site with `see` and `act` in the browser
 * session that belongs to it, and sends its verdict. Every call in that
 * session is recorded here as a step with its screenshot, so that the report
 * rests on what the browser saw and not on what the AI remembers:
 *
 *   <home>/audits/<id>/state.json   what was asked, and the steps
 *   <home>/audits/<id>/s1.png …     the screenshot of each step
 *
 * An id is 16 hex characters and nothing else, so it cannot name a folder
 * outside. The session's name holds it, so an audit goes on after the
 * server was started again. After {@link AUDIT_IDLE_MS} without a call an
 * audit takes no more steps and no verdict: the site may have changed, and
 * the AI's memory of it has. The folder stays until it is pruned with the
 * other artifacts (artifacts-prune.ts).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { defaultArtifactDir } from "../artifacts-prune.js";
import type { PageProblemKind } from "../block-page.js";
import type { ScoringDimension } from "../dimension-guide.js";
import { howLong } from "../session/errors.js";
import type { ConsoleError, Persona } from "../types.js";

/** How long an audit waits for its next call. */
export const AUDIT_IDLE_MS = 2 * 60 * 60 * 1000;
/** The most steps the walk of an `audit_url` can have. */
export const AUDIT_MAX_STEPS = 40;

const ID = /^[0-9a-f]{16}$/;
const SESSION = /^audit-([0-9a-f]{16})$/;

/** The tools an audit can come from. */
export type AuditTool = "audit_url" | "explore_url";

/** What of a persona an audit works with: nothing of its test accounts and its proxy. */
export type AuditPersona = Pick<
  Persona,
  "id" | "display_name" | "locale" | "timezone" | "viewport" | "network_profile" | "device_class" | "mental_model" | "critical_concerns"
>;

export interface AuditCriterion {
  id: string;
  description: string;
  /** `pixelcheck`: decided from the recorded steps. `you`: by the AI. */
  decided_by: "pixelcheck" | "you";
}

/** One call of the walk. */
export interface AuditStep {
  /** `s1`, `s2`, … */
  id: string;
  tool: "see" | "act";
  /** What the call did, one entry per action, without what was typed. */
  did: string[];
  status: "ok" | "error";
  error?: string;
  /** Where the page was at the end, credentials redacted. */
  url: string;
  title: string;
  at: string;
  duration_ms: number;
  /** The file in the audit's folder. Absent when there is no picture, and then no issue can cite the step. */
  screenshot?: string;
  screenshot_sha256?: string;
  console_errors: ConsoleError[];
  /** Errors a script of the page did not catch, all of them. */
  page_errors: number;
  failed_requests: number;
  page_problem?: PageProblemKind;
}

export interface CallerAudit {
  id: string;
  tool: AuditTool;
  url: string;
  goal: string;
  persona: AuditPersona;
  /** The only sites the session opens: the audited one, until its first call says otherwise. */
  sites: string[];
  dimensions: ScoringDimension[];
  criteria: AuditCriterion[];
  max_steps: number;
  created_at: string;
  last_used_at: string;
  steps: AuditStep[];
  /** Why the browser was not the same one all the way: one line each. */
  interruptions: string[];
  /** Set once the verdict was accepted. */
  reported?: { at: string; result: unknown };
}

/** An audit that cannot be used: a bad id, an unknown one, one that is over. */
export class CallerAuditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallerAuditError";
  }
}

export function auditDir(id: string): string {
  return path.join(defaultArtifactDir("audits"), id);
}

export function sessionOf(id: string): string {
  return `audit-${id}`;
}

/** The audit a session belongs to. */
export function auditIdOf(session: string): string | undefined {
  return SESSION.exec(session)?.[1];
}

const stateFile = (id: string): string => path.join(auditDir(id), "state.json");

/** Write the whole state under another name first, so that no reader sees half of it. */
export function saveAudit(audit: CallerAudit): void {
  const file = stateFile(audit.id);
  const draft = `${file}.${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(draft, JSON.stringify(audit), { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(draft, file);
  } catch (err) {
    fs.rmSync(draft, { force: true });
    throw err;
  }
}

/** Begin an audit. No browser is opened. */
export function createAudit(
  fields: Pick<CallerAudit, "tool" | "url" | "goal" | "persona" | "sites" | "dimensions" | "criteria" | "max_steps">,
  now = new Date(),
): CallerAudit {
  const at = now.toISOString();
  const audit: CallerAudit = {
    id: crypto.randomBytes(8).toString("hex"),
    ...fields,
    created_at: at,
    last_used_at: at,
    steps: [],
    interruptions: [],
  };
  fs.mkdirSync(auditDir(audit.id), { recursive: true, mode: 0o700 });
  saveAudit(audit);
  return audit;
}

/** The audit `id`, also one that is over. */
export function readAudit(id: unknown): CallerAudit {
  if (typeof id !== "string" || !ID.test(id)) {
    throw new CallerAuditError("`audit_id` must be the 16 characters (0-9, a-f) that a reply with status awaiting_walkthrough gave.");
  }
  let text: string;
  try {
    text = fs.readFileSync(stateFile(id), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new CallerAuditError(`There is no audit ${id}. Call audit_url or explore_url with a url to start one.`);
  }
  return JSON.parse(text) as CallerAudit;
}

export function expiresAt(audit: CallerAudit): string {
  return new Date(Date.parse(audit.last_used_at) + AUDIT_IDLE_MS).toISOString();
}

export function isExpired(audit: CallerAudit, now = new Date()): boolean {
  return audit.reported === undefined && now.getTime() >= Date.parse(expiresAt(audit));
}

/** Refuse an audit that waited too long. */
export function refuseExpired(audit: CallerAudit, now = new Date()): void {
  if (!isExpired(audit, now)) return;
  const n = audit.steps.length;
  const kept = n > 0 ? ` What it recorded (${n} ${n === 1 ? "step" : "steps"}) is in ${auditDir(audit.id)}.` : "";
  throw new CallerAuditError(
    `Audit ${audit.id} is over: nothing was done for ${howLong(AUDIT_IDLE_MS)}, and the site may have changed since. No report was written.${kept} ` +
      `Call ${audit.tool} with a url to start again.`,
  );
}

/** The audit the session `id` belongs to, for one more step. Throws when it takes none. */
export function auditForStep(id: string, now = new Date()): CallerAudit {
  const audit = readAudit(id);
  refuseExpired(audit, now);
  if (audit.reported) {
    throw new CallerAuditError(
      `Audit ${id} has its report, so its session takes no more steps. Use another session name, or call ${audit.tool} with a url to start a new audit.`,
    );
  }
  if (audit.steps.length >= audit.max_steps) {
    throw new CallerAuditError(
      `Audit ${id} has all of its ${audit.max_steps} steps. Call ${audit.tool} with audit_id and your verdict; what you did not get to can be cannot_tell.`,
    );
  }
  return audit;
}
