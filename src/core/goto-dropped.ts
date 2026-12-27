/**
 * `page.goto` that also ends when the connection is lost in the middle of
 * the page, when the page is stopped on its way elsewhere before it has
 * loaded, or when WebKit does not open the port.
 *
 * When a site closes the connection before it has answered, the browser
 * fails the navigation and `page.goto` throws at once. When it closes it
 * after the headers, the page has already been opened: the browser reports
 * the request as failed and never fires the page's load events, and
 * `page.goto` waits for them until its timeout. The half of the page that
 * arrived is not the page, so this is a failure, and it is known at once.
 *
 * A page that goes elsewhere before it has loaded gives up the rest of
 * itself. When PixelCheck keeps it from going there, it stays as it is, and
 * no browser fires its load events any more, not even once its images have
 * failed. Only the network is still reported idle.
 *
 * A port that browsers keep pages from, WebKit refuses with nothing but a
 * console message, and `page.goto` would wait until its timeout again.
 */
import type { ConsoleMessage, Page, Request, Response } from "playwright";

import { browserNameOf, isAborted } from "./browser/browser-name.js";

/** How long `page.goto` may still end by itself after the page's request failed. */
const GRACE_MS = 500;

/** What WebKit writes when it does not open the port of an address, which follows. */
const PORT_REFUSED = /^Not allowed to use restricted network port \d+: (\S+)$/;

/** The connection was lost after the page had begun to open: the browser keeps what arrived and shows no error page. */
export class DroppedPageError extends Error {}

type OpeningPage = Pick<Page, "goto"> & Partial<Pick<Page, "on" | "off" | "mainFrame" | "context">>;

/**
 * `page.goto(url, options)`, rejecting with `page.goto: net::ERR_… at <url>`
 * when the document's own request fails after its answer has begun. Only
 * the page's top-level document counts, never one in a frame, and not one
 * the page itself gave up to go somewhere else. `isStopped` tells whether
 * PixelCheck keeps the page from going to an address.
 */
export async function gotoUnlessDropped(
  page: OpeningPage,
  url: string,
  options?: Parameters<Page["goto"]>[1],
  isStopped: (url: string) => boolean = () => false,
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
  let href: string | undefined;
  try {
    href = new URL(url).href;
  } catch {
    // `goto` says what is wrong with it.
  }
  const onConsole = (message: ConsoleMessage): void => {
    // A message of the browser itself has no place in a script.
    if (message.type() !== "error" || message.location().url !== "") return;
    const refused = PORT_REFUSED.exec(message.text())?.[1];
    if (refused !== undefined && refused === href) fail(new Error(`page.goto: ${message.text()}`));
  };
  const onFailed = (req: Request): void => {
    if (!isDocument(req)) return;
    const reason = req.failure()?.errorText ?? "";
    if (options?.waitUntil !== "networkidle" && isStopped(req.url())) {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(`page.goto: stopped at ${req.url()}`)), GRACE_MS);
      return;
    }
    if (reason === "" || isAborted(reason)) return;
    clearTimeout(timer);
    // WebKit's words are the same as for a connection closed without a page.
    const what = /\s/.test(reason) ? `${reason.replace(/\.$/, "")} in the middle of the page` : reason;
    timer = setTimeout(() => fail(new DroppedPageError(`page.goto: ${what} at ${req.url()}`)), GRACE_MS);
  };
  page.on!("request", onRequest);
  page.on!("requestfailed", onFailed);
  const webkit = browserNameOf(page) === "webkit";
  if (webkit) page.on!("console", onConsole);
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
    if (webkit) page.off!("console", onConsole);
  }
}
