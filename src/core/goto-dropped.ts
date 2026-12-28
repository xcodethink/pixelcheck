/**
 * `page.goto` that also ends when the connection is lost in the middle of
 * the page, when the page went elsewhere before it had loaded and stays
 * where it is, or when WebKit does not open the port.
 *
 * When a site closes the connection before it has answered, the browser
 * fails the navigation and `page.goto` throws at once. When it closes it
 * after the headers, the page has already been opened: the browser reports
 * the request as failed and never fires the page's load events, and
 * `page.goto` waits for them until its timeout. The half of the page that
 * arrived is not the page, so this is a failure, and it is known at once.
 *
 * A page that goes elsewhere before it has loaded gives up the rest of
 * itself. When PixelCheck keeps it from going there, or there is no page
 * there but a file to download or an answer without content, it stays as it
 * is, and no browser fires its load events any more, not even once its
 * images have failed. Only the network is still reported idle.
 *
 * A port that browsers keep pages from, WebKit refuses with nothing but a
 * console message, and `page.goto` would wait until its timeout again.
 */
import { STATUS_CODES } from "node:http";
import type { ConsoleMessage, Download, Page, Request, Response } from "playwright";

import { browserNameOf, isAborted } from "./browser/browser-name.js";
import { settlesWithin } from "./call-scope.js";
import { clipText } from "./error-text.js";
import { removableListeners } from "./removable-listeners.js";
import { leaveUnfinished } from "./unfinished-page.js";
import { withoutFragment } from "./without-fragment.js";

/** How long `page.goto` may still end by itself after the page's request failed. */
const GRACE_MS = 500;

/** How long it may take to be known that a page stays, once `page.goto` has ended: {@link GRACE_MS}, and having the page drawn. */
const STAY_KNOWN_MS = 2_000;

/** Playwright's words for a navigation that was given up, with what the browser calls that. */
const GOTO_GIVEN_UP = /^page\.goto: ([^;\n]+?)(?:; maybe frame was detached\?| at \S+)?(?:\n|$)/;

/** What WebKit writes when it does not open the port of an address, which follows. */
const PORT_REFUSED = /^Not allowed to use restricted network port \d+: (\S+)$/;

/** The answers a browser shows no page for: it stays where it is. */
const NO_CONTENT: ReadonlySet<number> = new Set([204, 205]);

/** Whether an answer of this status has a page in it, one that says what went wrong included; a redirect has none. */
const hasPage = (status: number): boolean => !NO_CONTENT.has(status) && (status < 300 || status === 304 || status >= 400);

/** The connection was lost after the page had begun to open: the browser keeps what arrived and shows no error page. */
export class DroppedPageError extends Error {}

type OpeningPage = Pick<Page, "goto"> & Partial<Pick<Page, "on" | "off" | "mainFrame" | "context" | "evaluateHandle">>;

/**
 * Told that the page stays as it was when it went elsewhere, before it had
 * loaded, with what the one who made the call should know of it. There is
 * nothing to add to a download, which the page tells of itself.
 */
export type OnStay = (warning?: string) => void;

const stayed = (status: number): string =>
  `Before it had loaded, the page went on to an address that answered ${named(status)}. It stayed as it was then, so a part of it may be missing.`;

const named = (status: number): string => `${status} ${STATUS_CODES[status]}`;

/**
 * `page.goto(url, options)`, rejecting with `page.goto: net::ERR_… at <url>`
 * when the document's own request fails after its answer has begun. Only
 * the page's top-level document counts, never one in a frame, and not one
 * the page itself gave up to go somewhere else. `isStopped` tells whether
 * PixelCheck keeps the page from going to an address.
 *
 * `onStay` is for a caller that shows the page as it is. With it, a page
 * that went to a file or to an answer without content before it had loaded
 * counts as opened, and an address that itself has no content fails with
 * a sentence that says so. Without it, the one is waited for until the
 * timeout, and the other fails in the browser's words.
 */
export async function gotoUnlessDropped(
  page: OpeningPage,
  url: string,
  options?: Parameters<Page["goto"]>[1],
  isStopped: (url: string) => boolean = () => false,
  onStay?: OnStay,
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
  let stay: (response: Response) => void = () => undefined;
  let fail: (err: Error) => void = () => undefined;
  const ended = new Promise<Response>((resolve, reject) => {
    stay = resolve;
    fail = reject;
  });
  /** How many documents the page has asked for. */
  let trips = 0;
  /** The page will not load any further: say so, unless it goes on to another document or `page.goto` ends by itself. */
  const giveUp = (say: () => void): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const trip = trips;
      void leaveUnfinished(page).then(() => {
        if (trip === trips) say();
      });
    }, GRACE_MS);
  };
  const onRequest = (req: Request): void => {
    if (!isDocument(req)) return;
    // The page is on its way to another document; that one decides.
    trips++;
    clearTimeout(timer);
  };

  /** The answers with a page in them; the last is the page that is there now, unless its request was given up. */
  const pages: Response[] = [];
  let answer: { to: Request; status: number } | undefined;
  let file: string | undefined;
  let left: Request | undefined;
  const shownPage = (): Response | undefined => pages.filter((res) => res.request() !== left).at(-1);
  /** Called when one more of these is known: browsers tell of a download before or after the request for it is given up. */
  const mayStay = (): void => {
    const shown = shownPage();
    if (!onStay || !left || !shown || options?.waitUntil === "networkidle") return;
    const status = answer?.to === left ? answer.status : 0;
    if (NO_CONTENT.has(status)) giveUp(() => (onStay(stayed(status)), stay(shown)));
    else if (file !== undefined && withoutFragment(file) === withoutFragment(left.url())) giveUp(() => (onStay(), stay(shown)));
  };
  const onResponse = (res: Response): void => {
    const to = res.request();
    if (!isDocument(to)) return;
    answer = { to, status: res.status() };
    if (hasPage(answer.status)) pages.push(res);
  };
  const onDownload = (download: Download): void => {
    file = download.url();
    mayStay();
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
      return giveUp(() => fail(new Error(`page.goto: stopped at ${req.url()}`)));
    }
    if (reason === "" || isAborted(reason)) {
      left = req;
      return mayStay();
    }
    // WebKit's words are the same as for a connection closed without a page.
    const what = /\s/.test(reason) ? `${reason.replace(/\.$/, "")} in the middle of the page` : reason;
    giveUp(() => fail(new DroppedPageError(`page.goto: ${what} at ${req.url()}`)));
  };
  const listeners = removableListeners(page as Page);
  listeners.on("request", onRequest);
  listeners.on("requestfailed", onFailed);
  if (onStay) {
    listeners.on("response", onResponse);
    listeners.on("download", onDownload);
  }
  if (browserNameOf(page) === "webkit") listeners.on("console", onConsole);
  /**
   * Firefox now and then ends `page.goto` itself, as given up, for a page
   * that is there and went elsewhere: whether it stays is known only after.
   */
  const orStays = async (err: unknown): Promise<never> => {
    const reason = GOTO_GIVEN_UP.exec(err instanceof Error ? err.message : String(err))?.[1];
    if (onStay && shownPage() && options?.waitUntil !== "networkidle" && reason !== undefined && isAborted(reason)) {
      await settlesWithin(ended, STAY_KNOWN_MS);
    }
    throw err;
  };
  try {
    const opened = page.goto(url, options).catch(orStays);
    // Left behind when the race is lost: it ends with the page's next
    // navigation or its close, and nobody waits for it.
    opened.catch(() => undefined);
    return await Promise.race([opened, ended]);
  } catch (err) {
    // With a page before it, the answer was to that page and not to the address.
    if (!onStay || !answer || !NO_CONTENT.has(answer.status) || pages.length > 0) throw err;
    const [said] = (err instanceof Error ? err.message : String(err)).split("\n");
    throw new Error(`${clipText(url, 80)} answered ${named(answer.status)}, so it has no page to show.\nDetail: ${said}`, { cause: err });
  } finally {
    clearTimeout(timer);
    trips++;
    listeners.removeAll();
  }
}
