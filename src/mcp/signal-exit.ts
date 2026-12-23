/**
 * Stop the MCP server on SIGTERM or SIGHUP, also while a browser is open.
 *
 * Node ends a process on these signals only while nothing listens for
 * them. Playwright listens while it has a browser open: its handler closes
 * the browsers and does not exit, and the open stdin keeps the server
 * running. A client or supervisor that sent SIGTERM waited, then had to
 * kill the server.
 *
 * The server now exits once the browsers are closed, or after
 * `STOP_GRACE_MS`, whichever comes first. A browser is taken to be closing
 * while a listener for the signal that was added after these handlers is
 * still there: Playwright adds its own when it launches a browser and
 * removes it after the last one closes. At exit Playwright kills any
 * browser still running. A second signal exits at once. With no browser
 * open the exit is immediate, as it was.
 */

import { isDeleteAtExitListener } from "../core/delete-at-exit.js";
import { getLogger } from "../core/logger.js";

const log = getLogger("mcp.signal");

/** How long open browsers get to close after the signal. */
export const STOP_GRACE_MS = 5_000;

/** The exit code for each signal: 128 plus the signal's number. */
const EXIT_CODES = { SIGTERM: 143, SIGHUP: 129 } as const;

type StopSignal = keyof typeof EXIT_CODES;
type Listener = (...args: unknown[]) => void;

/** The part of `process` this uses; tests pass a stand-in. */
export interface SignalTarget {
  on(event: StopSignal, listener: Listener): unknown;
  off(event: StopSignal, listener: Listener): unknown;
  listeners(event: StopSignal): unknown[];
}

export interface StopSignalOptions {
  graceMs?: number;
  pollMs?: number;
  exit?: (code: number) => void;
  target?: SignalTarget;
}

/** Install the handlers. Returns a function that removes them. */
export function exitOnStopSignals(opts: StopSignalOptions = {}): () => void {
  const graceMs = opts.graceMs ?? STOP_GRACE_MS;
  const pollMs = opts.pollMs ?? 50;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const target: SignalTarget = opts.target ?? (process as unknown as SignalTarget);
  let stopping = false;
  const installed = new Map<StopSignal, Listener>();

  for (const signal of Object.keys(EXIT_CODES) as StopSignal[]) {
    const code = EXIT_CODES[signal];
    // Listeners already here belong to something else, not to a browser.
    const before = new Set(target.listeners(signal));
    const handler: Listener = () => {
      if (stopping) {
        exit(code);
        return;
      }
      stopping = true;
      log.info({ signal }, "stopping on signal");
      const deadline = Date.now() + graceMs;
      // The listener that deletes a unit's browser profile at a signal is not
      // a browser closing.
      const browserClosing = () =>
        target.listeners(signal).some((l) => l !== handler && !before.has(l) && !isDeleteAtExitListener(l));
      const check = (): void => {
        if (!browserClosing() || Date.now() >= deadline) {
          exit(code);
          return;
        }
        setTimeout(check, pollMs);
      };
      check();
    };
    installed.set(signal, handler);
    target.on(signal, handler);
  }

  return () => {
    for (const [signal, handler] of installed) target.off(signal, handler);
  };
}
