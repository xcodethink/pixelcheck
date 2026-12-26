/**
 * `page.goto` that also ends when the connection is lost in the middle of
 * the page.
 *
 * When a site closes the connection before it has answered, the browser
 * fails the navigation and `page.goto` throws at once. When it closes it
 * after the headers, the page has already been opened: the browser reports
 * the request as failed and never fires the page's load events, and
 * `page.goto` waits for them until its timeout. The half of the page that
 * arrived is not the page, so this is a failure, and it is known at once.
 */
import type { Page, Request, Response } from "playwright";

import { isAborted } from "./browser/browser-name.js";

/** How long `page.goto` may still end by itself after the page's request failed. */
const GRACE_MS = 500;

/** The connection was lost after the page had begun to open: the browser keeps what arrived and shows no error page. */
export class DroppedPageError extends Error {}

type OpeningPage = Pick<Page, "goto"> & Partial<Pick<Page, "on" | "off" | "mainFrame">>;

/**
 * `page.goto(url, options)`, rejecting with `page.goto: net::ERR_… at <url>`
 * when the document's own request fails after its answer has begun. Only
 * the page's top-level document counts, never one in a frame, and not one
 * the page itself gave up to go somewhere else.
 */
export async function gotoUnlessDropped(
  page: OpeningPage,
  url: string,
  options?: Parameters<Page["goto"]>[1],
): Promise<Response | null> {
  const { on, off, mainFrame } = page;
  if (!on || !off || !mainFrame) return page.goto(url, options);

  const isDocument = (req: Request): boolean => {
    try {
      return req.isNavigationRequest() && req.frame() === mainFrame.call(page);
    } catch {
      return false; // A service worker's request has no frame.
    }
  };
  let timer: NodeJS.Timeout | undefined;
  let fail: (err: Error) => void = () => undefined;
  const dropped = new Promise<never>((_resolve, reject) => {
    fail = reject;
  });
  const onRequest = (req: Request): void => {
    // The page is on its way to another document; that one decides.
    if (isDocument(req)) clearTimeout(timer);
  };
  const onFailed = (req: Request): void => {
    if (!isDocument(req)) return;
    const reason = req.failure()?.errorText ?? "";
    if (reason === "" || isAborted(reason)) return;
    clearTimeout(timer);
    timer = setTimeout(() => fail(new DroppedPageError(`page.goto: ${reason} at ${req.url()}`)), GRACE_MS);
  };
  page.on!("request", onRequest);
  page.on!("requestfailed", onFailed);
  try {
    const opened = page.goto(url, options);
    // Left behind when the race is lost: it ends with the page's next
    // navigation or its close, and nobody waits for it.
    opened.catch(() => undefined);
    return await Promise.race([opened, dropped]);
  } finally {
    clearTimeout(timer);
    page.off!("request", onRequest);
    page.off!("requestfailed", onFailed);
  }
}
