/**
 * The cancel signal of the tool call that is running.
 *
 * The MCP server runs each tool call inside `runInCallScope`, with the
 * signal the client aborts when it cancels the call. Code deep inside the
 * call (the browser launcher, the model client, the result cache) reads
 * it from here instead of having it passed through every function, the
 * same way the cost guard keeps per-call counters.
 *
 * Outside a call (the CLI, tests that call a primitive directly) there is
 * no signal and nothing is ever cancelled.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const scope = new AsyncLocalStorage<AbortSignal>();

/** Thrown when work is refused or stopped because its tool call was cancelled. */
export class CallCancelledError extends Error {
  constructor(reason?: unknown) {
    super(reason === undefined ? "The tool call was cancelled." : `The tool call was cancelled: ${String(reason)}`);
    this.name = "CallCancelledError";
  }
}

/** Run `fn` with `signal` as the current call's cancel signal. */
export function runInCallScope<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  if (!signal) return fn();
  return scope.run(signal, fn);
}

/** The current call's cancel signal, or undefined outside a call. */
export function callSignal(): AbortSignal | undefined {
  return scope.getStore();
}

/** True once the current call has been cancelled. */
export function isCallCancelled(): boolean {
  return scope.getStore()?.aborted === true;
}

/** Throw `CallCancelledError` when the current call has been cancelled. */
export function throwIfCallCancelled(): void {
  const signal = scope.getStore();
  if (signal?.aborted) throw new CallCancelledError(signal.reason);
}

/**
 * The current call's cancel signal as an option for a Playwright action or
 * navigation, which then ends as soon as the call is cancelled, also when
 * the browser stays open; nothing outside a call.
 */
export function endsWithCall(): { signal?: AbortSignal } {
  const signal = scope.getStore();
  return signal ? { signal } : {};
}

/** `work`, or a `CallCancelledError` as soon as the current call is cancelled. The work itself is not stopped. */
export async function orCancelled<T>(work: Promise<T>): Promise<T> {
  const signal = scope.getStore();
  if (!signal) return work;
  work.catch(() => undefined);
  if (signal.aborted) throw new CallCancelledError(signal.reason);
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new CallCancelledError(signal.reason));
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([work, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * What a failure caught inside the call is reported as: `CallCancelledError`
 * when the call had already been cancelled when the failure was caught (the
 * cancel closed what it was waiting on), otherwise the failure itself. Call
 * it where the failure is caught, before cleanup that may outlast a cancel
 * arriving later.
 */
export function cancelOr(err: unknown): unknown {
  if (err instanceof CallCancelledError) return err;
  const signal = scope.getStore();
  return signal?.aborted ? new CallCancelledError(signal.reason) : err;
}

/**
 * How long work stopped by a cancel or a time limit is waited for. The
 * cancel closes the browser and aborts PixelCheck's own requests, so the
 * work normally ends within a few seconds. Stagehand's own model requests
 * do not see the cancel: work still waiting on one after this long is left
 * to end in the background.
 */
export const STOPPED_WORK_WAIT_MS = 10_000;

/** Whether `work` settles (resolves or rejects) within `ms`. Never throws. */
export async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `fetch` that also stops when the current call is cancelled: a request
 * made after the cancel never starts, and one in flight is aborted.
 * Outside a call it is plain `fetch`.
 */
export const callScopedFetch: typeof fetch = (input, init) => {
  const signal = scope.getStore();
  if (!signal) return fetch(input, init);
  // `init.signal` replaces a Request's own signal, so keep both.
  const own = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const merged = own ? AbortSignal.any([own, signal]) : signal;
  return fetch(input, { ...init, signal: merged });
};
