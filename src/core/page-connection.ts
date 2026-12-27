/**
 * Our own connection to a page through the browser's developer protocol, for
 * what Playwright has no call for. Only Chromium has that protocol; in
 * another browser there is none.
 *
 * It is kept as long as the page, and shared by all that need one. When a
 * connection to a page ends, or switches the protocol's Network domain off,
 * Chromium tells a page that was taken offline that it is online again:
 * `navigator.onLine` turns true and the page gets an `online` event. Its
 * requests still fail, but what it does then, such as showing "Back online"
 * or trying to send what it kept, is not what it does offline.
 *
 * So nobody closes it, and whoever switches something on through it switches
 * it off again: no close does that here.
 */
import type { CDPSession, Frame, Page } from "playwright";

const connections = new WeakMap<Page | Frame, Promise<CDPSession>>();

/**
 * The connection to `page`, or to a frame in it. Rejects in another browser
 * than Chromium, and for a frame that the connection of the page around it
 * reaches.
 */
export async function connectionTo(page: Page, target: Page | Frame = page): Promise<CDPSession> {
  const kept = connections.get(target);
  if (kept) return kept;
  const opening = page.context().newCDPSession(target);
  connections.set(target, opening);
  const forget = (): void => void connections.delete(target);
  // It ends with the page, or when the frame joins the process of the page around it.
  opening.then((cdp) => cdp.once("close", forget), forget);
  return opening;
}
