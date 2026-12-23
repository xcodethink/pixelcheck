import * as fs from "node:fs";

/**
 * Folders to delete if the process exits before their owner gets to: a
 * unit's browser profile, which holds the cookies of the sites it visited.
 *
 * A stop signal can end a run through `process.exit` while a unit is still
 * open: Playwright's SIGINT handler closes the browsers and exits, and so
 * does the MCP server on SIGTERM and SIGHUP. The unit's own clean-up never
 * runs then, but the process's "exit" event does, synchronously, so the
 * folders still pending are deleted there. A process killed outright
 * (SIGKILL) runs nothing.
 */
const pending = new Set<string>();
let listening = false;

function deletePending(): void {
  for (const dir of pending) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // The process is exiting; there is nothing more to do with it.
    }
  }
}

/** Delete `dir` when the process exits, unless {@link keepAtExit} is called first. */
export function deleteAtExit(dir: string): void {
  pending.add(dir);
  if (listening) return;
  listening = true;
  process.on("exit", deletePending);
}

/** The owner has dealt with `dir` itself: leave it alone at exit. */
export function keepAtExit(dir: string): void {
  pending.delete(dir);
}

/** The folders still to delete at exit. */
export function pendingAtExit(): ReadonlySet<string> {
  return pending;
}
