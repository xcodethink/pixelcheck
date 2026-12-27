/**
 * Stop the MCP server on SIGINT, SIGTERM or SIGHUP, also while a browser is
 * open.
 *
 * Node ends a process on these signals only while nothing listens for
 * them. Playwright listens while it has a browser open: its handler closes
 * the browsers and does not exit, and the open stdin keeps the server
 * running. A client or supervisor that sent SIGTERM waited, then had to
 * kill the server.
 *
 * The server now exits once its calls are cancelled (`finish`) and the
 * browsers are closed, or after `STOP_GRACE_MS`, whichever comes first. A
 * client that stops the server sends one signal after another and then kills
 * it: Claude Code sends SIGINT, SIGTERM 0.1 s later and SIGKILL 0.4 s after
 * that. So the time is short, and the next signal of another kind does not
 * cut it shorter; the same signal a second time exits at once. With no
 * browser open and nothing to finish the exit is immediate, as it was.
 *
 * A browser is taken to be closing while a listener for the signal that was
 * added after these handlers is still there: Playwright adds its own when
 * it launches a browser and removes it after the last one closes. At exit
 * Playwright kills any browser still running.
 */

import { isDeleteAtExitListener } from "../core/delete-at-exit.js";
import { getLogger } from "../core/logger.js";

const log = getLogger("mcp.signal");

/** How long the calls get to end, and the browsers to close, after the signal. */
export const STOP_GRACE_MS = 300;

/** The exit code for each signal: 128 plus the signal's number. */
const EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;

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
  /** What to finish before the exit: cancel the calls in flight, close the browsers that outlive a call. */
  finish?: () => Promise<void>;
}

/** Install the handlers. Returns a function that removes them. */
export function exitOnStopSignals(opts: StopSignalOptions = {}): () => void {
  const graceMs = opts.graceMs ?? STOP_GRACE_MS;
  const pollMs = opts.pollMs ?? 20;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const target: SignalTarget = opts.target ?? (process as unknown as SignalTarget);
  let stopping: StopSignal | undefined;
  const installed = new Map<StopSignal, Listener>();

  for (const signal of Object.keys(EXIT_CODES) as StopSignal[]) {
    const code = EXIT_CODES[signal];
    // Listeners already here belong to something else, not to a browser.
    const before = new Set(target.listeners(signal));
    const handler: Listener = () => {
      if (stopping) {
        if (stopping === signal) exit(code);
        return;
      }
      stopping = signal;
      log.info({ signal }, "stopping on signal");
      const deadline = Date.now() + graceMs;
      // The listener that deletes a unit's browser profile at a signal is not
      // a browser closing.
      const browserClosing = () =>
        target.listeners(signal).some((l) => l !== handler && !before.has(l) && !isDeleteAtExitListener(l));
      let finished = opts.finish === undefined;
      let exited = false;
      let next: NodeJS.Timeout | undefined;
      const check = (): void => {
        clearTimeout(next);
        if (exited) return;
        if ((finished && !browserClosing()) || Date.now() >= deadline) {
          exited = true;
          exit(code);
          return;
        }
        next = setTimeout(check, Math.min(pollMs, Math.max(0, deadline - Date.now())));
      };
      check();
      const onFinished = (): void => {
        finished = true;
        check();
      };
      opts.finish?.().then(onFinished, onFinished);
    };
    installed.set(signal, handler);
    target.on(signal, handler);
  }

  return () => {
    for (const [signal, handler] of installed) target.off(signal, handler);
  };
}
