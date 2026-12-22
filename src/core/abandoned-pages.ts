/**
 * Pages PixelCheck gave up on.
 *
 * A step the agent wrote can land on a page the URL check refuses. PixelCheck
 * then leaves it for about:blank; when that fails, it closes the page and
 * gives up on it. Closing can take a while, and until it is done the page is
 * still open, so nothing may read or photograph it in the meantime: not the
 * step's failure screenshot, not the agent's next round, and not the unit's
 * failure screenshot.
 */

const abandoned = new WeakSet<object>();

/** Record that PixelCheck gave up on `page`; nothing more is read from it. */
export function giveUpOn(page: object): void {
  abandoned.add(page);
}

/** Whether PixelCheck gave up on `page` after a refused visit it could not leave. */
export function pageAbandoned(page: object): boolean {
  return abandoned.has(page);
}
