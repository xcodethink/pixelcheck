/**
 * The background program that keeps the browser between the commands
 * `pixelcheck open`, `click`, `see` and the others.
 *
 * It answers a command with the same tools, limits, network guard and reply
 * as the MCP server answers a client. The first command that needs it starts
 * it (client.ts). It ends by itself (lifecycle.ts), when `pixelcheck close
 * --all` asks it to, and when a command of another version, or with other
 * settings, finds it with nothing open. With something open it refuses that
 * command instead, and closes nothing.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";

import { cancelledBrowsersClosed } from "../core/browser/close-on-cancel.js";
import { isEntryPoint } from "../core/entry-point.js";
import { securePixelcheckHome } from "../core/home-dir.js";
import { processJobs } from "../core/jobs/runner.js";
import { getLogger } from "../core/logger.js";
import { ownIdentity, quickState } from "../core/process-identity.js";
import { browserSessions, stopBrowserSessions, sweepAbandonedSessions } from "../core/session/index.js";
import { sweepAtStart } from "../core/temp-dir.js";
import { getPackageVersion } from "../core/version.js";
import { makeDataNotice, modelToolNames } from "../mcp/data-notice.js";
import { ALL_TOOLS, buildDefaultRegistry, installProcessGuards, makeCallToolHandler } from "../mcp/server.js";
import { exitServer, SESSION_CLOSE_GRACE_MS, Shutdown } from "../mcp/shutdown.js";
import { exitOnStopSignals } from "../mcp/signal-exit.js";
import type { ToolContent, ToolResult } from "../mcp/result.js";
import { DAEMON_IDLE_MS, Lifecycle, LOOK_EVERY_MS } from "./lifecycle.js";
import { ownerOf } from "./owner.js";
import { daemonPlace, makePrivateFolder, daemonFolder, newSocket, readState, removeState, writeState, type DaemonPlace, type DaemonState } from "./place.js";
import { changedSettings, readLine, sameToken, settingsNow, type DaemonAnswer, type DaemonRequest } from "./protocol.js";

const log = getLogger("daemon");

/** How long the browsers get to close by themselves, and to write their sign-ins, when nothing presses. */
const CLOSE_GRACE_MS = 2_000;
/** How long the program takes at most to end. */
const LEAVE_LIMIT_MS = 4_000;
/** How long a command gets to say what it wants once it is connected. */
const HELLO_LIMIT_MS = 10_000;

export interface DaemonOptions {
  place: DaemonPlace;
  idleMs?: number;
  /** Called when commands can connect. */
  ready?: () => void;
}

/** Serve the commands given in `place.root` until it is time to end the process. */
export async function runDaemon({ place, idleMs = DAEMON_IDLE_MS, ready }: DaemonOptions): Promise<void> {
  installProcessGuards();
  const token = randomBytes(24).toString("hex");
  const settings = settingsNow(token);
  // A terminal shows no images. The reply names the file.
  process.env.PIXELCHECK_INLINE_IMAGE ??= "0";

  makePrivateFolder(daemonFolder());
  const version = getPackageVersion();
  const state: DaemonState = { ...ownIdentity(), version, socket: newSocket(place), token, root: place.root };
  process.on("exit", () => removeState(place, state));

  const calls = new Set<AbortController>();
  const shutdown = new Shutdown({ flushed: () => Promise.resolve() });
  let closeGraceMs = SESSION_CLOSE_GRACE_MS;
  shutdown.onStop(async () => {
    for (const call of calls) call.abort(new Error("PixelCheck's background program is ending"));
    await processJobs().stopAll();
    await cancelledBrowsersClosed();
  });
  shutdown.onStop(() => stopBrowserSessions(closeGraceMs));
  exitOnStopSignals({ finish: () => shutdown.stop(), exit: exitServer });

  const server = net.createServer((socket) => void serve(socket));
  const life = new Lifecycle({
    idleMs,
    sessions: () => browserSessions().list().map((s) => s.name),
    closeSession: (name) => browserSessions().close(name),
    isThere: (owner) => quickState(owner) !== "gone",
    reachable: () => readState(place.state)?.token === token && (process.platform === "win32" || fs.existsSync(state.socket)),
    end: leave,
  });

  let leaving = false;
  /** End the program. From this moment on a command that comes starts another one. */
  function leave(why: string): void {
    if (leaving) return;
    leaving = true;
    clearInterval(looking);
    removeState(place, state);
    server.close();
    closeGraceMs = CLOSE_GRACE_MS;
    shutdown.leave(why, 0, LEAVE_LIMIT_MS);
  }

  const callTool = makeCallToolHandler(
    buildDefaultRegistry(),
    () => ({ name: "pixelcheck-cli", version }),
    makeDataNotice(modelToolNames(ALL_TOOLS)),
    // Each command compares its version with this program's.
    () => null,
  );

  async function call(socket: net.Socket, { tool, args = {}, pid }: DaemonRequest): Promise<ToolResult<ToolContent>> {
    const ended = life.callBegins();
    const controller = new AbortController();
    calls.add(controller);
    socket.once("close", () => controller.abort(new Error("the command was stopped")));
    // Asked while the command is certainly there.
    const owner = ownerOf(pid);
    try {
      const { signal } = controller;
      const requestId = randomBytes(8).toString("hex");
      const extra = { signal, requestId, sendNotification: async () => undefined } as unknown as Parameters<typeof callTool>[1];
      const reply = callTool({ method: "tools/call", params: { name: tool!, arguments: args } }, extra);
      return (await shutdown.track(reply)) as unknown as ToolResult<ToolContent>;
    } finally {
      life.usedBy(await owner, typeof args.session === "string" ? args.session : undefined);
      calls.delete(controller);
      ended();
    }
  }

  /** Why this program does not serve a command; null when it does. */
  function refusal(request: DaemonRequest): Extract<DaemonAnswer, { refused: unknown }> | null {
    const open = browserSessions().list().map((s) => s.name);
    const has = open.length > 0 ? `It has ${open.length === 1 ? "the session" : "the sessions"} ${open.join(", ")} open` : "It is working on another command";
    const then = `${has}, so it was not replaced. To replace it, which closes them, run \`pixelcheck close --all\`, and then the command again.`;
    if (request.version !== version) {
      return { refused: "version_mismatch", message: `The browser is kept by PixelCheck ${version}, and this command is of PixelCheck ${request.version}. ${then}` };
    }
    const changed = changedSettings(settings, request.settings ?? {});
    if (changed.length === 0) return null;
    return { refused: "settings_changed", message: `${changed.join(", ")} ${changed.length === 1 ? "is" : "are"} not set as when the browser was opened. ${then}` };
  }

  async function answer(socket: net.Socket, request: DaemonRequest): Promise<DaemonAnswer> {
    if (leaving) return { leaving: true };
    if (request.op === "stop") {
      leave("pixelcheck close --all");
      return { stopped: true };
    }
    const no = refusal(request);
    if (no && life.busy) return no;
    if (no) {
      leave(no.refused);
      return { leaving: true };
    }
    if (request.op !== "call" || typeof request.tool !== "string") return { refused: "bad_request", message: "PixelCheck's background program did not understand the command." };
    return { reply: await call(socket, request) };
  }

  async function serve(socket: net.Socket): Promise<void> {
    socket.on("error", () => socket.destroy());
    const tooSlow = setTimeout(() => socket.destroy(), HELLO_LIMIT_MS);
    try {
      const request = JSON.parse(await readLine(socket)) as DaemonRequest;
      clearTimeout(tooSlow);
      if (!sameToken(request?.token, token)) return void socket.destroy();
      socket.end(`${JSON.stringify(await answer(socket, request))}\n`);
    } catch (err) {
      clearTimeout(tooSlow);
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "a command could not be answered");
      socket.destroy();
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(state.socket, resolve);
  });
  if (process.platform !== "win32") fs.chmodSync(state.socket, 0o600);
  writeState(place.state, state);
  const looking = setInterval(() => life.look(), LOOK_EVERY_MS);
  ready?.();
  log.info({ root: place.root, version }, "waiting for commands");

  try {
    securePixelcheckHome();
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not check data directory permissions");
  }
  void sweepAbandonedSessions().then(sweepAtStart);
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  runDaemon({ place: daemonPlace(process.argv[2]), ready: () => process.send?.({ ready: true }) }).catch((err: unknown) => {
    // Into the log file, of which the command shows the end.
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  });
}
