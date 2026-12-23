import * as fs from "node:fs";

/**
 * Folders to delete if the process ends before their owner gets to: a
 * unit's browser profile, which holds the cookies of the sites it visited.
 *
 * A stop signal can end a run while a unit is still open. Playwright's
 * SIGINT handler closes the browsers and exits, and so does the MCP server
 * on SIGTERM and SIGHUP; the unit's own clean-up never runs then, but the
 * process's "exit" event does, synchronously, so the folders still pending
 * are deleted there. When nothing else listens for the signal (before the
 * browser starts, after it closed, or after the owner could not delete the
 * folder), Node would end the process without an "exit" event; so while a
 * folder is pending, this listens for SIGINT, SIGTERM and SIGHUP itself,
 * deletes the folders, and, if nothing else listens, stops listening and
 * sends the signal again, so the process ends as the signal would have
 * ended it. With no folder pending it does not listen. A process killed
 * outright (SIGKILL) runs nothing.
 *
 * Chromium can hold files for a moment after it exits, so each deletion is
 * retried as the owner's is.
 */
const pending = new Set<string>();
let listeningForExit = false;

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type StopSignal = (typeof SIGNALS)[number];

/** The same retries as a unit's own clean-up (src/core/runner.ts). */
const REMOVE_OPTIONS: fs.RmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };

function deletePending(): void {
  for (const dir of pending) {
    try {
      fs.rmSync(dir, REMOVE_OPTIONS);
      pending.delete(dir);
    } catch {
      // Still held: left pending, so a later chance (the "exit" event after
      // a signal) tries again.
    }
  }
}

function onSignal(signal: StopSignal): void {
  deletePending();
  // Another listener (Playwright, the MCP server) decides how the process
  // ends, and the "exit" event then tries again whatever is still pending.
  if (process.listenerCount(signal) > 1) return;
  stopListeningForSignals();
  process.kill(process.pid, signal);
}

const signalListeners = new Map<StopSignal, () => void>(SIGNALS.map((s) => [s, () => onSignal(s)]));

/** True for a listener this module added, which is not a browser closing (see src/mcp/signal-exit.ts). */
export function isDeleteAtExitListener(listener: unknown): boolean {
  for (const l of signalListeners.values()) if (l === listener) return true;
  return false;
}

let listeningForSignals = false;

function startListeningForSignals(): void {
  if (listeningForSignals) return;
  listeningForSignals = true;
  for (const [signal, listener] of signalListeners) process.on(signal, listener);
}

function stopListeningForSignals(): void {
  if (!listeningForSignals) return;
  listeningForSignals = false;
  for (const [signal, listener] of signalListeners) process.off(signal, listener);
}

/** Delete `dir` when the process ends, unless {@link keepAtExit} is called first. */
export function deleteAtExit(dir: string): void {
  pending.add(dir);
  startListeningForSignals();
  if (listeningForExit) return;
  listeningForExit = true;
  process.on("exit", deletePending);
}

/** The owner has dealt with `dir` itself: leave it alone at exit. */
export function keepAtExit(dir: string): void {
  pending.delete(dir);
  if (pending.size === 0) stopListeningForSignals();
}

/** The folders still to delete at exit. */
export function pendingAtExit(): ReadonlySet<string> {
  return pending;
}
