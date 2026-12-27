/**
 * What a long tool call says about itself while it runs: how far it has got,
 * what it has found so far, and what it has spent.
 *
 * The code that knows this is deep inside the call (the loop of an audit, a
 * load of a page, the place where a model call is charged), so it is not
 * handed a listener through every function: it reports here, and the job the
 * call belongs to gets it. Outside a job these functions do nothing.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** How far a call has got. */
export interface Progress {
  /** Parts done, and how many there are (at most, when that is not known exactly). */
  done?: number;
  total?: number;
  /** What it is doing now, in a few words of PixelCheck's own: never text of the page. */
  doing?: string;
  /**
   * What there is so far, for a reader who will not get the result. It is
   * stored and shown as it is, so secrets have to be gone and page text fenced.
   * Its fields replace those of the same name reported before.
   */
  partial?: Record<string, unknown>;
}

/** Who gets the reports: the job. */
export interface ProgressListener {
  /** The call has its place among the calls that open pages, and starts to work. */
  started(): void;
  progress(progress: Progress): void;
  spent(usd: number): void;
}

const listeners = new AsyncLocalStorage<ProgressListener>();

/** Run `fn`, with everything it reports going to `listener`. */
export function withProgressListener<T>(listener: ProgressListener, fn: () => T): T {
  return listeners.run(listener, fn);
}

/** Whether anyone listens, for a report that takes work to make. */
export function hasProgressListener(): boolean {
  return listeners.getStore() !== undefined;
}

export function reportStarted(): void {
  listeners.getStore()?.started();
}

export function reportProgress(progress: Progress): void {
  listeners.getStore()?.progress(progress);
}

/** A model call that ended and was charged. */
export function reportSpent(usd: number): void {
  listeners.getStore()?.spent(usd);
}
