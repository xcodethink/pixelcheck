/**
 * The time limit of a whole tool call.
 *
 * `timeout_ms` limits each wait for the page: opening it and, in `act`,
 * each step. The rest of a call has limits of its own (10 s for each read
 * of the page, 30 s for a screenshot, 120 s for a model request, 5 s to
 * close the browser), but nothing limited their sum: on a page that keeps
 * a script running, each read waits its full limit in turn, so a call
 * given `timeout_ms: 5000` could take minutes.
 *
 * Each call to a tool that takes `timeout_ms` (`see`, `act`, `extract`,
 * `judge`, `compare`, `diagnose`) now has a limit for the whole call: the
 * page waits its arguments allow, plus `CALL_TIME_MARGIN_MS` for starting
 * and closing the browser, settling and reading the page, the screenshot
 * and the model calls. When the limit passes, the call is stopped the way
 * a cancel stops it (its browser is closed, model requests are aborted,
 * nothing is cached) and the reply says so. The limit starts when the call
 * starts, after any wait for a place in the page-call queue.
 *
 * A call stopped by its limit or by the client is waited for at most
 * `STOPPED_WORK_WAIT_MS`; work still running then (a model request the
 * cancel cannot reach) is left to end in the background.
 */

import {
  CallCancelledError,
  settlesWithin,
  STOPPED_WORK_WAIT_MS,
} from "../core/call-scope.js";
import type { ToolCallContext } from "./registry.js";

/**
 * What a call gets besides its page waits: starting and closing the
 * browser, settling and reading the page, the screenshot and the model
 * calls.
 */
export const CALL_TIME_MARGIN_MS = 120_000;

/** The page wait a tool uses when `timeout_ms` is not given. */
const DEFAULT_PAGE_WAIT_MS = 30_000;

/** The longest delay `setTimeout` keeps; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The limit of one call, in milliseconds. */
export interface CallTimeLimit {
  /** The page waits the call's `timeout_ms` (and its steps) allow. */
  pageWaitMs: number;
  /** `CALL_TIME_MARGIN_MS`. */
  marginMs: number;
  /** `pageWaitMs + marginMs`. */
  totalMs: number;
}

/**
 * One page wait as the tools use it: `fallback` when `value` is not a
 * usable number, and no limit for 0, which Playwright reads as "wait for
 * ever".
 */
function pageWaitMs(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value === 0 ? Number.POSITIVE_INFINITY : value;
}

/** What one `act` step may wait: its own `timeout_ms`, a `wait` step's `ms`, or the call's `timeout_ms`. */
function stepWaitMs(step: unknown, fallback: number): number {
  if (step === null || typeof step !== "object") return fallback;
  const s = step as { type?: unknown; ms?: unknown; timeout_ms?: unknown };
  if (s.type === "wait") {
    return typeof s.ms === "number" && Number.isFinite(s.ms) ? Math.max(0, s.ms) : fallback;
  }
  return pageWaitMs(s.timeout_ms, fallback);
}

/**
 * The limit of a call to `tool` with `args`, or undefined when the tool
 * takes no `timeout_ms`. The page waits are one `timeout_ms` (default
 * 30 s) for the page, plus, for `act`, what each step may wait. A
 * `timeout_ms` of 0 leaves the call without a limit, as it leaves the
 * page waits.
 */
export function callTimeLimit(
  tool: { inputSchema?: Record<string, unknown> },
  args: Record<string, unknown>,
): CallTimeLimit | undefined {
  const properties = tool.inputSchema?.properties;
  if (properties === null || typeof properties !== "object" || !("timeout_ms" in properties)) {
    return undefined;
  }
  const callWait = pageWaitMs(args.timeout_ms, DEFAULT_PAGE_WAIT_MS);
  let waits = callWait;
  if (Array.isArray(args.steps)) {
    for (const step of args.steps) waits += stepWaitMs(step, callWait);
  }
  return { pageWaitMs: waits, marginMs: CALL_TIME_MARGIN_MS, totalMs: waits + CALL_TIME_MARGIN_MS };
}

function seconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(1)));
}

/** Why a call was stopped: it ran past its time limit. */
export class CallTimeLimitError extends Error {
  constructor(readonly limit: CallTimeLimit) {
    super(
      `The call did not finish within ${seconds(limit.totalMs)} s, so it was stopped and its browser closed.\n` +
        `The limit is the page waits its timeout_ms allows (${seconds(limit.pageWaitMs)} s) plus ` +
        `${seconds(limit.marginMs)} s to start and close the browser, read the page and call the model. ` +
        "A page that keeps running a script, or a model that answers slowly, can hold a call this long. " +
        "Retry, or pass a larger timeout_ms.",
    );
    this.name = "CallTimeLimitError";
  }
}

/** Resolves when `signal` aborts. */
function whenAborted(signal: AbortSignal): { promise: Promise<"stopped">; dispose: () => void } {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<"stopped">((resolve) => {
    if (signal.aborted) return resolve("stopped");
    onAbort = () => resolve("stopped");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    dispose: () => {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Run one call under `limit` and the client's cancel. `run` receives the
 * context the call runs with: its signal aborts when the client cancels or
 * the limit passes, and its `deadline` is when the limit passes.
 *
 * Once the signal aborts, the call's work is waited for at most
 * `STOPPED_WORK_WAIT_MS`. A call stopped by its limit then throws
 * `CallTimeLimitError`, whatever the work returned meanwhile (it ran on a
 * closed browser). A call the client cancelled returns what the work
 * returned within that time, or throws `CallCancelledError`.
 */
export async function runWithinCallLimit<T>(
  limit: CallTimeLimit | undefined,
  ctx: ToolCallContext,
  run: (ctx: ToolCallContext) => Promise<T>,
  stoppedWaitMs: number = STOPPED_WORK_WAIT_MS,
): Promise<T> {
  const stop = new AbortController();
  const limited = limit !== undefined && limit.totalMs <= MAX_TIMER_MS;
  const timer = limited
    ? setTimeout(() => stop.abort(new CallTimeLimitError(limit)), limit.totalMs)
    : undefined;
  const signal = limited ? AbortSignal.any([ctx.signal, stop.signal]) : ctx.signal;
  const stopped = whenAborted(signal);
  try {
    const work = run({
      ...ctx,
      signal,
      deadline: limited ? performance.now() + limit.totalMs : Number.POSITIVE_INFINITY,
    });
    // Work left to end in the background must not fail unhandled.
    work.catch(() => undefined);
    const first = await Promise.race([
      work.then(
        () => "done" as const,
        () => "done" as const,
      ),
      stopped.promise,
    ]);
    if (first === "stopped") {
      const ended = await settlesWithin(work, stoppedWaitMs);
      if (stop.signal.aborted) throw stop.signal.reason;
      if (!ended) throw new CallCancelledError(ctx.signal.reason);
    }
    return await work;
  } finally {
    clearTimeout(timer);
    stopped.dispose();
  }
}
