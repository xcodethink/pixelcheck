/**
 * Closing a one-shot browser the moment its tool call is cancelled.
 *
 * `close()` normally takes a fraction of a second. A browser that has
 * stopped responding can hold it for 30 seconds or more, so after a short
 * grace the browser's process group is killed. On macOS and Linux
 * Playwright starts Chromium as the leader of its own process group; the
 * group is found by a marker switch added to the launch arguments, which
 * Chromium ignores. Windows has no process groups, so there the close
 * alone is relied on.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";

import { CallCancelledError, callSignal } from "../call-scope.js";
import { getLogger } from "../logger.js";
import { processMarks } from "../process-identity.js";

const log = getLogger("browser.cancel");
const execFileAsync = promisify(execFile);

/** How long a cancelled browser gets to close before its process group is killed. */
export const CLOSE_GRACE_MS = 500;

/**
 * How long an ordinary close may take. A close normally takes a fraction of
 * a second; a browser that has stopped answering held it for 30 seconds or
 * more. Past the limit, a browser launched inside a tool call has its
 * process group killed, so the long-lived MCP server does not keep it; one
 * launched outside a call (no marker) is left to Playwright, which kills it
 * when the process exits.
 */
export const CLOSE_LIMIT_MS = 5_000;

/**
 * Wait for `closing` for at most `limitMs`; past it the close goes on in the
 * background. For a close that cannot kill anything itself: a Stagehand
 * session closes over the browser's debugging connection, so a browser that
 * has stopped answering can hold it as long as it holds the browser's close.
 */
export async function waitAtMost(closing: Promise<unknown>, limitMs: number = CLOSE_LIMIT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    closing.then(
      () => undefined,
      () => undefined,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, limitMs);
    }),
  ]);
  clearTimeout(timer);
}

/** The browsers being closed because their call was cancelled. */
const closingOnCancel = new Set<Promise<void>>();

/** Resolves when no browser is being closed because of a cancel any more. Never rejects. */
export async function cancelledBrowsersClosed(): Promise<void> {
  while (closingOnCancel.size > 0) await Promise.all(closingOnCancel);
}

/** The launch marker of each browser launched inside a call, for a close that hangs. */
const markers = new WeakMap<object, string>();

/** The marker switch `launched` was started with, when it was launched here. */
export function markerOf(launched: object): string | undefined {
  return markers.get(launched);
}

const MARKER_SWITCH = "--pixelcheck-launch-id";

/** A Chromium switch that names one launch, so its process can be found. */
export function launchMarkerArg(): string {
  return `${MARKER_SWITCH}=${randomBytes(8).toString("hex")}`;
}

interface Closable {
  close(): Promise<void>;
  once(event: string, listener: () => void): unknown;
}

function isClosable(value: unknown): value is Closable {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Closable).close === "function" &&
    typeof (value as Closable).once === "function"
  );
}

/**
 * Tie a browser (or persistent context) just launched to the current
 * call: when the call is cancelled, close it at once. When the call was
 * already cancelled during the launch, close it and throw
 * `CallCancelledError`. Outside a call, return it untouched.
 *
 * `marker` is the switch from `launchMarkerArg` passed to this launch, if
 * any; without it a browser that does not close is left to Playwright.
 */
export async function closeOnCallCancel<T>(launched: T, marker: string | undefined): Promise<T> {
  if (marker && launched !== null && typeof launched === "object") markers.set(launched, marker);
  const signal = callSignal();
  if (!signal || !isClosable(launched)) return launched;
  if (signal.aborted) {
    await closeNow(launched, marker);
    throw new CallCancelledError(signal.reason);
  }
  const onAbort = (): void => {
    const closing = closeNow(launched, marker).finally(() => closingOnCancel.delete(closing));
    closingOnCancel.add(closing);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  // A Browser says "disconnected" when it goes; a persistent context says "close".
  const gone = typeof (launched as { newContext?: unknown }).newContext === "function"
    ? "disconnected"
    : "close";
  launched.once(gone, () => signal.removeEventListener("abort", onAbort));
  return launched;
}

/**
 * Close `target`; if it has not closed within `graceMs`, kill the process
 * group of the browser launched with `marker`. Never throws.
 */
export async function closeNow(
  target: { close(): Promise<void> },
  marker: string | undefined,
  graceMs: number = CLOSE_GRACE_MS,
): Promise<void> {
  let closed = false;
  const closing = target.close().then(
    () => {
      closed = true;
    },
    () => {
      closed = true;
    },
  );
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    closing,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, graceMs);
    }),
  ]);
  clearTimeout(timer);
  if (closed || !marker) return;
  await killProcessGroup(marker);
}

/**
 * The pid of the browser launched with `marker`: the process whose command
 * line, or its marks, carry it and that leads its process group. A renderer or any other
 * process that merely mentions the marker leads none, so it is never taken
 * for the browser. Null when there is none, and on Windows. Never throws.
 */
export async function launchedPid(marker: string): Promise<number | null> {
  if (process.platform === "win32") return null;
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,pgid=,args="], {
      maxBuffer: 32 * 1024 * 1024,
    }));
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not list processes");
    return null;
  }
  const leaders: number[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const pgid = Number(m[2]);
    if (pid !== pgid || pgid <= 1) continue;
    if (m[3]!.split(/\s+/).includes(marker)) return pid;
    leaders.push(pid);
  }
  if (process.platform !== "linux") return null;
  for (const pid of leaders) if ((await processMarks(pid)).split(" ").includes(marker)) return pid;
  return null;
}

/**
 * Kill, with SIGKILL, the process group of the browser launched with
 * `marker`. Returns whether a group was killed. Never throws.
 */
export async function killProcessGroup(marker: string): Promise<boolean> {
  const pgid = await launchedPid(marker);
  if (pgid === null) return false;
  try {
    process.kill(-pgid, "SIGKILL");
    log.info({ pgid }, "killed a browser that did not close");
    return true;
  } catch (err) {
    log.warn(
      { pgid, err: err instanceof Error ? err.message : String(err) },
      "could not kill a browser that did not close",
    );
    return false;
  }
}
