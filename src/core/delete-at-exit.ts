import * as fs from "node:fs";

/**
 * Folders to delete if the process ends before their owner gets to: a
 * unit's browser profile, which holds the cookies of the sites it visited.
 *
 * A stop signal can end a run while a unit is still open. Playwright's
 * SIGINT handler closes the browsers and exits, and so does the MCP server
 * on SIGTERM and SIGHUP; the unit's own clean-up never runs then, but the
 * process's "exit" event does, synchronously, so the folders still pending
 * are deleted there, once the browser is closed and can no longer write to
 * them. When nothing else listens for the signal (before the browser
 * starts, after it closed, or after the owner could not delete the
 * folder), Node would end the process without an "exit" event; so while a
 * folder is pending, this listens for SIGINT, SIGTERM and SIGHUP itself,
 * and if nothing else listens, deletes the folders, stops listening and
 * sends the signal again, so the process ends as the signal would have
 * ended it. With no folder pending it does not listen. A process killed
 * outright (SIGKILL) runs nothing; its folder is deleted by the next start
 * (temp-dir.ts).
 *
 * Chromium can hold files for a moment after it exits, so each deletion is
 * retried as the owner's is.
 */
const pending = new Set<string>();
/** For a folder that a child process writes to: what stops that process. */
const writers = new Map<string, () => void>();
let listeningForExit = false;

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
type StopSignal = (typeof SIGNALS)[number];

/**
 * About as long as a unit's own clean-up (src/core/runner.ts), with shorter
 * waits at first: a process told to stop is soon killed if it does not end.
 */
const REMOVE_OPTIONS: fs.RmOptions = { recursive: true, force: true, maxRetries: 16, retryDelay: 20 };

function deletePending(): void {
  for (const dir of pending) {
    try {
      writers.get(dir)?.();
      fs.rmSync(dir, REMOVE_OPTIONS);
      pending.delete(dir);
    } catch {
      // Still held: left pending, so a later chance (the "exit" event after
      // a signal) tries again.
    }
  }
}

function onSignal(signal: StopSignal): void {
  // Another listener (Playwright, the MCP server) closes the browser and
  // decides how the process ends; the "exit" event then deletes the folders.
  // Deleting them now, while the browser is still open, would let it write
  // its profile again as it closes.
  if (process.listenerCount(signal) > 1) return;
  deletePending();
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

/**
 * Delete `dir` when the process ends, unless {@link keepAtExit} is called
 * first. `stopWriter` is called just before, to stop a child process that
 * would go on writing into it.
 */
export function deleteAtExit(dir: string, stopWriter?: () => void): void {
  pending.add(dir);
  if (stopWriter) writers.set(dir, stopWriter);
  startListeningForSignals();
  if (listeningForExit) return;
  listeningForExit = true;
  process.on("exit", deletePending);
}

/** The owner has dealt with `dir` itself: leave it alone at exit. */
export function keepAtExit(dir: string): void {
  pending.delete(dir);
  writers.delete(dir);
  if (pending.size === 0) stopListeningForSignals();
}

/**
 * Move the deletion behind every other "exit" listener there is now. Call it
 * just before `process.exit()`: Playwright kills the browsers that are still
 * open in an "exit" listener of its own, which it adds when it starts the
 * first browser, after a unit's folder was registered here. In the order
 * they were added, the folder would be deleted first and the browser would
 * write into it again. `also` are more folders to delete then, such as the
 * profile Playwright makes for each browser, which it deletes only once,
 * while the browser it has just killed can still be writing.
 */
export function deleteLastAtExit(also: Iterable<string> = []): void {
  for (const dir of also) pending.add(dir);
  if (pending.size === 0) return;
  listeningForExit = true;
  process.off("exit", deletePending);
  process.on("exit", deletePending);
}

/** The folders still to delete at exit. */
export function pendingAtExit(): ReadonlySet<string> {
  return pending;
}
