/**
 * A time limit for reading a page.
 *
 * Playwright sets no limit on a script run in the page (`page.evaluate`):
 * while the page runs a script of its own that does not return, or is
 * navigating to an address that has not answered, such a call waits
 * forever, and so does the tool call that made it. Reads and checks made
 * of a page run under this limit instead.
 */

import type { Page } from "playwright";

/** How long one read of a page may take. */
export const PAGE_READ_LIMIT_MS = 10_000;

/** Thrown when the page did not answer a read within its limit. */
export class PageNotAnsweringError extends Error {
  /** What happened, without the advice to retry: a key that was sent must not simply be sent again. */
  readonly reason: string;

  constructor(what: string, ms: number) {
    const reason =
      `The page did not answer within ${ms / 1000} s while ${what}: it is busy running a script, ` +
      "or still navigating to an address that has not answered.";
    super(`${reason} Retry once the page has finished loading.`);
    this.name = "PageNotAnsweringError";
    this.reason = reason;
  }
}

/**
 * `read`, or a `PageNotAnsweringError` once `ms` pass. `what` completes
 * "while …", e.g. "reading its title". The read itself is not stopped;
 * closing the page ends it.
 */
export async function withinReadLimit<T>(read: Promise<T>, what: string, ms: number = PAGE_READ_LIMIT_MS): Promise<T> {
  // A read that fails after the limit has no one waiting for it.
  read.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PageNotAnsweringError(what, ms)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The page's title, or "" when it cannot be read (the page navigated away
 * meanwhile, for one). A page that does not answer throws
 * `PageNotAnsweringError`: the reads after it would not be answered either.
 */
export async function readTitle(page: Pick<Page, "title">): Promise<string> {
  try {
    return await withinReadLimit(page.title(), "reading its title");
  } catch (err) {
    if (err instanceof PageNotAnsweringError) throw err;
    return "";
  }
}
