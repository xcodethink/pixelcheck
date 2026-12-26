/**
 * A close-up for `see`: one element or one area of the page, drawn larger.
 *
 * Text of 10 px cannot be read reliably in a screenshot of a whole page. A
 * close-up is not that screenshot enlarged, which would only enlarge its
 * pixels: Chromium draws the area again at the larger size, text included.
 * The page is not told, so it neither changes its layout nor loads other
 * images, and a browser session can go on with it. An image on the page has
 * no more detail than the page loaded.
 */
import type { Locator, Page } from "playwright";

import { orCancelled } from "./call-scope.js";
import { clipText } from "./error-text.js";
import { captureMasked } from "./masked-screenshot.js";
import { withinReadLimit } from "./page-read-limit.js";

/** The longest side of a close-up, in pixels: what a vision model takes without scaling it down. */
export const ZOOM_MAX_EDGE = 1568;
export const ZOOM_DEFAULT_SCALE = 2;
export const ZOOM_MAX_SCALE = 4;

/** How long an element that is not there, or not visible, gets to appear. */
const FIND_LIMIT_MS = 3_000;
const FIND_INTERVAL_MS = 100;
/** How long the page gets to start loading what a scroll brought into view. */
const LAZY_START_MS = 300;
/** How many matches of a selector are looked at for a visible one. */
const MATCHES_LOOKED_AT = 20;

export interface ZoomRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What to show: an element (`selector`), or an area in page pixels (`region`). */
export type ZoomTarget = { selector: string; region?: undefined } | { region: ZoomRegion; selector?: undefined };

export type ZoomOptions = ZoomTarget & {
  /** How much larger than on the page, 1 to 4. Default 2. */
  scale?: number;
};

/** What a close-up shows, in page pixels measured from the top left of the page. */
export interface ZoomInfo extends ZoomRegion {
  selector?: string;
  /** How much larger than on the page it is. */
  scale: number;
  /** Why it shows less, or is smaller, than was asked for. */
  note?: string;
}

export function zoomScale(zoom: ZoomOptions): number {
  return Math.min(ZOOM_MAX_SCALE, Math.max(1, zoom.scale ?? ZOOM_DEFAULT_SCALE));
}

const px = (box: { width: number; height: number }): string => `${Math.round(box.width)}x${Math.round(box.height)} px`;

/** Take the close-up. The page is scrolled to the element when it is out of view. */
export async function captureZoom(page: Page, zoom: ZoomOptions): Promise<{ png: Buffer; info: ZoomInfo }> {
  const { wanted, area, viewport } = zoom.selector === undefined ? await regionArea(page, zoom.region) : await elementArea(page, zoom.selector);

  const shown = { ...area, width: Math.min(area.width, ZOOM_MAX_EDGE), height: Math.min(area.height, ZOOM_MAX_EDGE) };
  const notes: string[] = [];
  // Less than a pixel is rounding.
  if (shown.width <= wanted.width - 1 || shown.height <= wanted.height - 1) {
    notes.push(
      `Only ${px(shown)} of ${px(wanted)} is shown` +
        (shown.width < area.width || shown.height < area.height ? "; pass another region for the rest." : ": the rest is outside the page."),
    );
  }

  // An area in view is taken as it stands. One that is not needs the page
  // laid out beyond the window, which moves what is fixed to the window.
  const inView =
    viewport !== undefined &&
    shown.x >= viewport.x &&
    shown.y >= viewport.y &&
    shown.x + shown.width <= viewport.x + viewport.width &&
    shown.y + shown.height <= viewport.y + viewport.height;

  const asked = zoomScale(zoom);
  const fitting = Math.floor(Math.min(asked, ZOOM_MAX_EDGE / shown.width, ZOOM_MAX_EDGE / shown.height) * 100) / 100;
  const { png, scale } = await captureMaskedAt(page, shown, fitting, inView);
  if (scale < asked) {
    notes.push(
      `Shown at ${scale} times its size, not ${asked}: ` +
        (scale < fitting ? "this browser does not draw a part of a page larger." : `an image is at most ${ZOOM_MAX_EDGE} px a side.`),
    );
  }
  return {
    png,
    info: {
      ...(zoom.selector === undefined ? {} : { selector: zoom.selector }),
      ...shown,
      scale,
      ...(notes.length > 0 ? { note: notes.join(" ") } : {}),
    },
  };
}

/** `area` with sensitive fields masked, `scale` times its size, or at its own size in a browser that cannot. */
async function captureMaskedAt(page: Page, area: ZoomRegion, scale: number, inView: boolean): Promise<{ png: Buffer; scale: number }> {
  const chromium = page.context().browser()?.browserType().name() === "chromium";
  if (!chromium || scale === 1) {
    return { png: await captureMasked(page, () => page.screenshot({ clip: area, fullPage: true, type: "png", scale: "css" })), scale: 1 };
  }
  const cdp = await page.context().newCDPSession(page);
  try {
    const png = await captureMasked(page, async () => {
      const { visualViewport } = await withinReadLimit(cdp.send("Page.getLayoutMetrics"), "measuring it");
      const pixelRatio = await withinReadLimit(
        page.evaluate(() => window.devicePixelRatio),
        "measuring it",
      );
      const shot = cdp.send("Page.captureScreenshot", {
        format: "png",
        clip: { ...area, scale: (scale * (visualViewport.scale ?? 1)) / pixelRatio },
        captureBeyondViewport: !inView,
      });
      return Buffer.from((await withinReadLimit(shot, "taking the close-up")).data, "base64");
    });
    return { png, scale };
  } finally {
    void cdp.detach().catch(() => undefined);
  }
}

interface Area {
  /** What was asked for. */
  wanted: { width: number; height: number };
  /** The part of it on the page, in whole pixels. */
  area: ZoomRegion;
  /** The part of the page in view; absent for an area given as such, which is measured on the whole page. */
  viewport?: ZoomRegion;
}

/** `box` cut to the page and to whole pixels, or null when nothing of it is on the page. */
function onPage(box: ZoomRegion, page: { width: number; height: number }): ZoomRegion | null {
  const x = Math.max(0, Math.floor(box.x));
  const y = Math.max(0, Math.floor(box.y));
  const width = Math.min(page.width, Math.ceil(box.x + box.width)) - x;
  const height = Math.min(page.height, Math.ceil(box.y + box.height)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** The size of the page and what of it is in view. */
async function measure(page: Page): Promise<{ size: { width: number; height: number }; viewport: ZoomRegion }> {
  return withinReadLimit(
    page.evaluate(() => {
      const html = document.documentElement;
      const body = document.body as HTMLElement | null;
      return {
        size: {
          width: Math.max(html.scrollWidth, body?.scrollWidth ?? 0),
          height: Math.max(html.scrollHeight, body?.scrollHeight ?? 0),
        },
        viewport: { x: window.scrollX, y: window.scrollY, width: html.clientWidth, height: window.innerHeight },
      };
    }),
    "measuring it",
  );
}

async function regionArea(page: Page, region: ZoomRegion): Promise<Area> {
  const { size } = await measure(page);
  const area = onPage(region, size);
  if (!area) {
    throw new Error(
      `zoom.region is outside the page: it starts at x ${region.x}, y ${region.y}, and the page is ${px(size)}. Pass an area on the page.`,
    );
  }
  return { wanted: region, area };
}

async function elementArea(page: Page, selector: string): Promise<Area> {
  const element = await firstVisible(page, selector);
  const before = await element.boundingBox({ timeout: FIND_LIMIT_MS });
  await element.scrollIntoViewIfNeeded({ timeout: FIND_LIMIT_MS });
  let box = await element.boundingBox({ timeout: FIND_LIMIT_MS });
  if (box?.x !== before?.x || box?.y !== before?.y) {
    await contentLoaded(page, element);
    box = await element.boundingBox({ timeout: FIND_LIMIT_MS });
  }
  const { size, viewport } = await measure(page);
  const area = box && onPage({ ...box, x: box.x + viewport.x, y: box.y + viewport.y }, size);
  if (!box || !area) throw notVisible(selector);
  return { wanted: box, area, viewport };
}

/** Content that loads only once it is scrolled into view gets a moment to do so. */
async function contentLoaded(page: Page, element: Locator): Promise<void> {
  await orCancelled(page.waitForTimeout(LAZY_START_MS));
  const loaded = element.evaluate(async (el, limitMs) => {
    const images = [el, ...el.querySelectorAll("img")].filter((e): e is HTMLImageElement => e instanceof HTMLImageElement && !e.complete);
    const all = Promise.all(
      images.map(
        (img) =>
          new Promise<void>((done) => {
            img.addEventListener("load", () => done(), { once: true });
            img.addEventListener("error", () => done(), { once: true });
          }),
      ),
    );
    await Promise.race([all, new Promise((done) => setTimeout(done, limitMs))]);
  }, FIND_LIMIT_MS);
  await withinReadLimit(loaded, "waiting for the images in the element");
}

const named = (selector: string): string => clipText(selector, 80);

function notVisible(selector: string): Error {
  return new Error(
    `${named(selector)} is on the page but not visible, so there is nothing to zoom in on. Open the part of the page that shows it first, with act in the same session.`,
  );
}

/** The first visible element that `selector` matches, once there is one. */
async function firstVisible(page: Page, selector: string): Promise<Locator> {
  const matches = page.locator(selector);
  const end = Date.now() + FIND_LIMIT_MS;
  for (;;) {
    const count = await withinReadLimit(matches.count(), "looking for the element");
    for (let i = 0; i < Math.min(count, MATCHES_LOOKED_AT); i++) {
      if (await withinReadLimit(matches.nth(i).isVisible(), "looking for the element")) return matches.nth(i);
    }
    if (Date.now() >= end) {
      if (count > 0) throw notVisible(selector);
      throw new Error(
        `No element matches ${named(selector)}, so there is nothing to zoom in on. Check the selector against dom.summary; if the element appears later, pass it as wait_for too.`,
      );
    }
    await orCancelled(page.waitForTimeout(FIND_INTERVAL_MS));
  }
}
