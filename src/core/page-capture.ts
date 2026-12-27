/**
 * What the primitives (`see`, `act`, `extract`) report about the captures
 * they save, the page geometry they measure, and whether the page changed
 * while they were read.
 *
 * A capture's width and height come from the PNG header of the file that
 * was written, never from the viewport: a full-page capture is as tall as
 * the page, as wide as the page when it overflows sideways, and scaled by
 * the device pixel ratio. A caller that crops or places the image by the
 * reported size needs the size of the file it will open.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { JSHandle, Page } from "playwright";

import { addressOf } from "./failed-load.js";
import { readPngSize } from "./image.js";
import { PageNotAnsweringError, readTitle, withinReadLimit } from "./page-read-limit.js";
import { trackRequests, type RequestTracker } from "./page-settle.js";
import { screenshotMasked } from "./masked-screenshot.js";

export interface CaptureInfo {
  path: string;
  sha256: string;
  bytes?: number;
  /** Pixel width read from the PNG header; absent when the header is unreadable. */
  width?: number;
  /** Pixel height read from the PNG header; absent when the header is unreadable. */
  height?: number;
}

/** Mirrors `PageLayoutSchema` in result-schema.ts. */
export interface PageLayout {
  viewport_width: number;
  scroll_width: number;
  horizontal_overflow: boolean;
  /** Whether a visitor can scroll sideways to the rest; only with `horizontal_overflow`. */
  horizontal_scrollable?: boolean;
  viewport_screenshot?: CaptureInfo;
}

/** Describe a capture already in memory, with its size read from the bytes. */
export function describeCapture(buf: Buffer, filePath: string, sha256: string): CaptureInfo {
  const size = readPngSize(buf);
  const info: CaptureInfo = { path: filePath, sha256, bytes: buf.length };
  if (size && size.width > 0 && size.height > 0) {
    info.width = size.width;
    info.height = size.height;
  }
  return info;
}

/** Write a capture and its `.sha256` sidecar, and describe what was written. */
export function saveCapture(buf: Buffer, filePath: string): CaptureInfo {
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  fs.writeFileSync(filePath, buf);
  fs.writeFileSync(`${filePath}.sha256`, sha256 + "\n");
  return describeCapture(buf, filePath, sha256);
}

/**
 * Measure how wide the page is against the viewport. Returns undefined when
 * the page cannot be measured (closed, navigating, not answering within the
 * read limit, or a test stub that does not answer with two widths), so a
 * measuring failure never fails the call.
 */
export async function measureLayout(page: Page): Promise<PageLayout | undefined> {
  return (await measure(page))?.layout;
}

/** The layout, and the device pixel ratio the page is drawn at (1 when the page does not say). */
async function measure(page: Page): Promise<{ layout: PageLayout; pixelRatio: number } | undefined> {
  let raw: unknown;
  try {
    raw = await withinReadLimit(
      page.evaluate(() => {
        const html = document.documentElement;
        const body = document.body as HTMLElement | null;
        // The window scrolls by html's overflow or, when that is `visible`,
        // by body's. When html has its own, body scrolls by itself.
        const htmlOverflow = getComputedStyle(html).overflowX;
        const bodyOverflow = body ? getComputedStyle(body).overflowX : "visible";
        const windowOverflow = htmlOverflow === "visible" ? bodyOverflow : htmlOverflow;
        return {
          layoutViewportWidth: window.innerWidth,
          // `overflow-x: hidden` on both html and body leaves the document's
          // scroll width at the viewport while body still holds the wider
          // content; set on only one of them, the document's scroll width
          // shows it. The larger of the two is the same in all three cases.
          layoutScrollWidth: Math.max(html.scrollWidth, body ? body.scrollWidth : 0),
          pixelRatio: window.devicePixelRatio,
          scrollsSideways:
            (!/hidden|clip/.test(windowOverflow) && html.scrollWidth > window.innerWidth) ||
            (body !== null &&
              htmlOverflow !== "visible" &&
              /auto|scroll/.test(bodyOverflow) &&
              body.scrollWidth > body.clientWidth),
        };
      }),
      "measuring its layout",
    );
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const { layoutViewportWidth, layoutScrollWidth, pixelRatio, scrollsSideways } = raw as Record<string, unknown>;
  if (typeof layoutViewportWidth !== "number" || typeof layoutScrollWidth !== "number") {
    return undefined;
  }
  if (!Number.isFinite(layoutViewportWidth) || !Number.isFinite(layoutScrollWidth)) {
    return undefined;
  }
  const viewportWidth = Math.round(layoutViewportWidth);
  const scrollWidth = Math.max(0, Math.round(layoutScrollWidth));
  if (viewportWidth <= 0) return undefined;
  const overflows = scrollWidth > viewportWidth;
  return {
    layout: {
      viewport_width: viewportWidth,
      scroll_width: scrollWidth,
      horizontal_overflow: overflows,
      ...(overflows && typeof scrollsSideways === "boolean" ? { horizontal_scrollable: scrollsSideways } : {}),
    },
    pixelRatio: typeof pixelRatio === "number" && Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1,
  };
}

/**
 * A file name in `dir` that no earlier capture of this call is using:
 * `<stem>.png`, else `<stem>-2.png`, `<stem>-3.png` and so on.
 */
export function freeCapturePath(dir: string, stem: string): string {
  let candidate = path.join(dir, `${stem}.png`);
  for (let n = 2; fs.existsSync(candidate); n++) {
    candidate = path.join(dir, `${stem}-${n}.png`);
  }
  return candidate;
}

/**
 * Measure the page and, when it is wider than the viewport, point to a
 * capture of just the viewport: what a visitor sees before scrolling
 * sideways. A full-page capture of such a page is stretched to the full
 * scroll width, so one more viewport-only capture is taken; a viewport-only
 * main capture already is that view and is reused.
 *
 * The same viewport capture is taken when the full-page capture came out
 * wider than the viewport (at the page's pixel ratio) on a page whose
 * scroll width does not say it overflows: Playwright sizes a full-page
 * capture by more measures than the scroll width, and the capture then
 * shows more than a visitor sees all the same.
 */
export async function captureLayout(args: {
  page: Page;
  runDir: string;
  fullPage: boolean;
  mainCapture: CaptureInfo | null;
}): Promise<PageLayout | undefined> {
  const measured = await measure(args.page);
  if (!measured) return undefined;
  const { layout, pixelRatio } = measured;
  const mainWidth = args.mainCapture?.width;
  const widerCapture =
    args.fullPage && mainWidth !== undefined && mainWidth > Math.ceil(layout.viewport_width * pixelRatio);
  if (!layout.horizontal_overflow && !widerCapture) return layout;
  if (!args.fullPage) {
    return args.mainCapture ? { ...layout, viewport_screenshot: args.mainCapture } : layout;
  }
  try {
    const buf = await screenshotMasked(args.page, { fullPage: false, type: "png" });
    const filePath = freeCapturePath(args.runDir, "screenshot-viewport");
    return { ...layout, viewport_screenshot: saveCapture(buf, filePath) };
  } catch {
    return layout;
  }
}

/**
 * The address and title a result reports with its screenshot, and a count,
 * kept in the page, of the changes made to its content from then on.
 */
export interface CaptureStart {
  url: string;
  title: string;
  /** The in-page count; null when it could not be started (a stand-in page, or no answer). */
  changes: JSHandle<{ count: { n: number }; observer: MutationObserver }> | null;
}

/**
 * Start counting changes to the page's content, just before its screenshot,
 * and read the address and title the result reports. The screenshot, the
 * text and the layout are read one after the other, and a page that changes
 * in between gives a result whose parts disagree: text the screenshot does
 * not show, a title from before.
 *
 * The count starts first: on a page that is on its way to another document
 * it starts in that one, once it is there, and the address and title are
 * read there as well, with everything that follows. `requestedUrl` is
 * reported when the page has no address to give.
 *
 * Counted: elements added or removed and text changed, outside the
 * document's head. Attribute changes are not counted: taking a screenshot
 * sets a style on the page's text fields and fires a resize event, which
 * many pages answer by restyling themselves, on a page whose content stays
 * the same. Throws `PageNotAnsweringError` for a page that does not answer;
 * the reads after it would not be answered either.
 */
export async function startCapture(page: Page, requestedUrl: string): Promise<CaptureStart> {
  const changes = await countChanges(page);
  let url = requestedUrl;
  try {
    url = addressOf(page) || requestedUrl;
  } catch {
    // The requested address stands.
  }
  return { url, title: await readTitle(page), changes };
}

/** The in-page count; null when it could not be started. */
async function countChanges(page: Page): Promise<CaptureStart["changes"]> {
  if (typeof page.evaluateHandle !== "function") return null;
  try {
    return await withinReadLimit(
      page.evaluateHandle(() => {
        const count = { n: 0 };
        const observer = new MutationObserver((records) => {
          for (const record of records) {
            if (!document.head || !document.head.contains(record.target)) count.n++;
          }
        });
        observer.observe(document, { subtree: true, childList: true, characterData: true });
        return { count, observer };
      }),
      // The first read of the page: what it does not answer is this.
      "reading its title",
    );
  } catch (err) {
    if (err instanceof PageNotAnsweringError) throw err;
    return null;
  }
}

/**
 * What became of the page since {@link startCapture}. `content`: the same
 * page, whose content, title or place on the page (`#part`) changed.
 * `page`: another address, or another document at the same one.
 */
export type CaptureChange = "none" | "content" | "page";

const withoutHash = (url: string): string => url.replace(/#.*$/, "");

/**
 * What became of the page since {@link startCapture}. The count stops here.
 * A page that does not answer within the read limit is not taken as
 * changed. Never throws.
 */
export async function changeSinceCapture(page: Page, start: CaptureStart): Promise<CaptureChange> {
  let moved: CaptureChange = "none";
  try {
    const now = addressOf(page);
    if (now !== start.url) moved = withoutHash(now) === withoutHash(start.url) ? "content" : "page";
  } catch {
    // No address to compare; the count below still runs.
  }
  const handle = start.changes;
  if (!handle) return moved;
  try {
    const now = await withinReadLimit(
      handle.evaluate((watch) => {
        watch.observer.disconnect();
        return { changes: watch.count.n, title: document.title };
      }),
      "checking it for changes",
    );
    if (moved !== "none") return moved;
    return now.changes > 0 || now.title !== start.title ? "content" : "none";
  } catch (err) {
    // The document the count ran in has gone.
    return err instanceof PageNotAnsweringError ? moved : "page";
  } finally {
    handle.dispose().catch(() => undefined);
  }
}

/** How often one result reads its page at most: a sign-in may go through a page or two on its way. */
const MAX_READINGS = 3;

/**
 * Read a page for a result with `read`, which reads everything the result
 * reports of the page and says what became of it meanwhile. A page that was
 * replaced by another one while it was read (a sign-in form that goes on to
 * the account a moment after the click) gives parts of two pages, or of one
 * that has only begun to arrive: it is waited for with `settle`, which is
 * given the requests of the page since, and read again, whole, up to
 * {@link MAX_READINGS} times in all. Returns whether the page had not
 * settled or was still changing at the last reading.
 */
export async function readWhole(
  page: Page,
  opts: { read: () => Promise<CaptureChange>; settle: (requests: RequestTracker) => Promise<boolean> },
): Promise<{ again: boolean; changing: boolean }> {
  const requests = trackRequests(page, { navigations: true });
  const read = async (): Promise<CaptureChange> => {
    const before = requests.documents();
    const change = await opts.read();
    return requests.documents() > before ? "page" : change;
  };
  try {
    let settled = true;
    for (let n = 1; ; n++) {
      const change = await read();
      if (change !== "page" || n === MAX_READINGS) return { again: n > 1, changing: change !== "none" || !settled };
      settled = await opts.settle(requests);
    }
  } finally {
    requests.stop();
  }
}
