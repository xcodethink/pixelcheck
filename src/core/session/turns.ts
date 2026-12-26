/**
 * One call at a time per session.
 *
 * Two calls that worked in one browser at once would type into each other's
 * pages. They take turns, in the order they arrived. A turn is given back
 * only when the work of its call has ended, also when that call was
 * cancelled and its client has long been answered.
 */
import { CallCancelledError } from "../call-scope.js";
import { howLong, SessionError } from "./errors.js";

/** How long a call waits for its turn. */
export const TURN_WAIT_MS = 30_000;

interface Waiter {
  tool: string;
  start: () => void;
}

export class Turns {
  private current: { tool: string; since: number } | undefined;
  private readonly waiting: Waiter[] = [];

  constructor(
    private readonly session: string,
    private readonly limitMs: number = TURN_WAIT_MS,
  ) {}

  /** The tool whose call has the turn now. */
  get tool(): string | undefined {
    return this.current?.tool;
  }

  /** True when no call has the turn or waits for it. */
  get free(): boolean {
    return this.current === undefined && this.waiting.length === 0;
  }

  /**
   * Wait for the turn. Resolves with the function that gives it back. Fails
   * with `session_busy` when it does not come in time, and with
   * `CallCancelledError` when `signal` aborts first.
   */
  take(tool: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new CallCancelledError(signal.reason));
    if (this.free) return Promise.resolve(this.begin(tool));
    return new Promise((resolve, reject) => {
      const leave = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const at = this.waiting.indexOf(waiter);
        if (at !== -1) this.waiting.splice(at, 1);
      };
      const onAbort = (): void => {
        leave();
        reject(new CallCancelledError(signal?.reason));
      };
      const waiter: Waiter = {
        tool,
        start: () => {
          leave();
          resolve(this.begin(tool));
        },
      };
      const timer = setTimeout(() => {
        const ahead = this.waiting.indexOf(waiter);
        leave();
        reject(this.busy(ahead));
      }, this.limitMs);
      this.waiting.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private begin(tool: string): () => void {
    this.current = { tool, since: performance.now() };
    let given = false;
    return () => {
      if (given) return;
      given = true;
      this.current = undefined;
      this.waiting[0]?.start();
    };
  }

  private busy(ahead: number): SessionError {
    const running = this.current
      ? `a ${this.current.tool} call has been running in it for ${howLong(performance.now() - this.current.since)}`
      : "another call is using it";
    const others = ahead > 0 ? `, and ${ahead} more ${ahead === 1 ? "is" : "are"} waiting before this one` : "";
    return new SessionError(
      "session_busy",
      `Session ${this.session} is busy: ${running}${others}. This call waited ${howLong(this.limitMs)} and did nothing. ` +
        "Try again once that call has ended, or use another session name.",
    );
  }
}
