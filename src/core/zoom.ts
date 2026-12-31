/**
 * A close-up for `see`: one element or one area of the page, drawn larger.
 *
 * Text of 10 px cannot be read reliably in a screenshot of a whole page. A
 * close-up is not that screenshot enlarged, which would only enlarge its
 * pixels: Chromium draws the area again at the larger size, text included.
 * The page is not told, so it neither changes its layout nor loads other
 * images. An image on the page has no more detail than the page loaded.
 *
 * A browser session goes on with the page, so a close-up leaves it as it was
 * (page-screen.ts), scrolled to where it was. What it does notice: that it
 * is scrolled to an element out of view and back, and that its window has
 * another size for a moment when the area is not all in view.
 */
import type { ElementHandle, JSHandle, Locator, Page } from "playwright";

import { orCancelled, settlesWithin } from "./call-scope.js";
import { clipText } from "./error-text.js";
import { captureMasked } from "./masked-screenshot.js";
import { withinReadLimit } from "./page-read-limit.js";
import { captureArea } from "./page-screen.js";
import { locate, type ElementTarget } from "./refs/target.js";

/** The longest side of a close-up, in pixels: what a vision model takes without scaling it down. */
export const ZOOM_MAX_EDGE = 1568;
export const ZOOM_DEFAULT_SCALE = 2;
export const ZOOM_MAX_SCALE = 4;

/** How long an element that is not there, or not visible, gets to appear. */
const FIND_LIMIT_MS = 3_000;
const FIND_INTERVAL_MS = 100;
/** How long the page gets to start loading what a scroll brought into view. */
const LAZY_START_MS = 300;
/** How long a close-up waits for the page to scroll back. A page too busy for that does so when it gets to it. */
const SCROLL_BACK_LIMIT_MS = 1_000;
/** How many matches of a selector are looked at for a visible one. */
const MATCHES_LOOKED_AT = 20;

export interface ZoomRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What to show: an element, named as in a step of `act`, or an area in page pixels (`region`). */
export type ZoomTarget = (ElementTarget & { region?: undefined }) | { region: ZoomRegion; selector?: undefined; ref?: undefined; find?: undefined };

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

const isWithin = (area: ZoomRegion, view: ZoomRegion): boolean =>
  area.x >= view.x && area.y >= view.y && area.x + area.width <= view.x + view.width && area.y + area.height <= view.y + view.height;

const isSame = (a: ZoomRegion, b: ZoomRegion): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** `area` without what is less than a pixel outside `view`: an element scrolled to the edge of the window ends up there. */
function withoutRounding(area: ZoomRegion, view: ZoomRegion): ZoomRegion {
  const cut = {
    x: Math.max(area.x, Math.ceil(view.x)),
    y: Math.max(area.y, Math.ceil(view.y)),
    right: Math.min(area.x + area.width, Math.floor(view.x + view.width)),
    bottom: Math.min(area.y + area.height, Math.floor(view.y + view.height)),
  };
  const inView = { x: cut.x, y: cut.y, width: cut.right - cut.x, height: cut.bottom - cut.y };
  const lost = Math.max(cut.x - area.x, cut.y - area.y, area.x + area.width - cut.right, area.y + area.height - cut.bottom);
  return lost <= 1 && inView.width > 0 && inView.height > 0 ? inView : area;
}

/** Whether what is further down the page has to be there first: not for an element, which is scrolled to, nor for an area in view. */
export async function needsWholePage(page: Page, zoom: ZoomOptions): Promise<boolean> {
  return zoom.region !== undefined && !isWithin(zoom.region, (await measure(page)).viewport);
}

/** Take the close-up. The page is scrolled to an element that is out of view, and back. */
export async function captureZoom(page: Page, zoom: ZoomOptions): Promise<{ png: Buffer; info: ZoomInfo }> {
  const target = zoom.region === undefined ? await visibleTarget(page, zoom) : undefined;
  const scrollBack = await rememberScroll(page, target?.element);
  try {
    return await capture(page, zoom, target);
  } finally {
    await scrollBack();
  }
}

async function capture(page: Page, zoom: ZoomOptions, target: Target | undefined): Promise<{ png: Buffer; info: ZoomInfo }> {
  if (zoom.region !== undefined) return captureOf(page, zoom, await regionArea(page, zoom.region));
  const place = await elementArea(page, target!);
  const taken = await captureOf(page, zoom, place);
  if (isWithin(place.area, place.viewport)) return taken;
  // For what does not fit the window the page was told of another size (see
  // `captureArea`). One that laid itself out anew for it is not where it was
  // measured, and stays that way: the second picture is right.
  // One that took the element away is shown as it was.
  const now = await elementPlace(page, target!).catch(() => place);
  return isSame(place.area, now.area) ? taken : captureOf(page, zoom, now);
}

async function captureOf(page: Page, zoom: ZoomOptions, { wanted, area, viewport }: Area): Promise<{ png: Buffer; info: ZoomInfo }> {
  const shown = { ...area, width: Math.min(area.width, ZOOM_MAX_EDGE), height: Math.min(area.height, ZOOM_MAX_EDGE) };
  const notes: string[] = [];
  // Less than a pixel is rounding.
  if (shown.width <= wanted.width - 1 || shown.height <= wanted.height - 1) {
    notes.push(
      `Only ${px(shown)} of ${px(wanted)} is shown` +
        (shown.width < area.width || shown.height < area.height ? "; pass another region for the rest." : ": the rest is outside the page."),
    );
  }

  const asked = zoomScale(zoom);
  const fitting = Math.floor(Math.min(asked, ZOOM_MAX_EDGE / shown.width, ZOOM_MAX_EDGE / shown.height) * 100) / 100;
  const { png, scale } = await captureMaskedAt(page, shown, fitting, isWithin(shown, viewport));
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
  if (!chromium) {
    return { png: await captureMasked(page, () => page.screenshot({ clip: area, fullPage: true, type: "png", scale: "css" })), scale: 1 };
  }
  return { png: await captureMasked(page, () => captureArea(page, area, scale, inView)), scale };
}

interface Area {
  /** What was asked for. */
  wanted: { width: number; height: number };
  /** The part of it on the page, in whole pixels. */
  area: ZoomRegion;
  /** The part of the page in view. */
  viewport: ZoomRegion;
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
  const { size, viewport } = await measure(page);
  const area = onPage(region, size);
  if (!area) {
    throw new Error(
      `zoom.region is outside the page: it starts at x ${region.x}, y ${region.y}, and the page is ${px(size)}. Pass an area on the page.`,
    );
  }
  return { wanted: region, area, viewport };
}

async function elementArea(page: Page, target: Target): Promise<Area> {
  const { element, called } = target;
  const before = await element.boundingBox({ timeout: FIND_LIMIT_MS });
  if (!before) throw new Error(`${called} has no size of its own, only what is in it has: it is not drawn (display: contents). Name an element inside it.`);
  await element.scrollIntoViewIfNeeded({ timeout: FIND_LIMIT_MS }).catch((err: unknown) => {
    if (!(err instanceof Error && err.name === "TimeoutError")) throw err;
    throw new Error(`${called} did not stay in one place for ${FIND_LIMIT_MS / 1_000} s, so it was not scrolled to: it may be moving. Pass a region in place of the selector.`);
  });
  const box = await element.boundingBox({ timeout: FIND_LIMIT_MS });
  if (box?.x !== before.x || box?.y !== before.y) {
    await contentLoaded(page, element);
  }
  return elementPlace(page, target);
}

/**
 * Runs in the page: how far the labels of a checkbox or a radio button reach
 * beyond it on each side. On its own it is a picture of an empty box; what
 * one agrees to with it is in its label. Null for any other element. A label
 * that would not fit the window with it is left out.
 */
const labelsAround = (el: Element): { left: number; top: number; right: number; bottom: number } | null => {
  if (!el.matches('input[type="checkbox" i], input[type="radio" i], [role="checkbox"], [role="radio"], [role="switch"]')) return null;
  const own = el.getBoundingClientRect();
  let { left, top, right, bottom } = own;
  const root = el.getRootNode() as Document | ShadowRoot;
  const named = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => (id ? root.getElementById(id) : null));
  // One made of a <div> has no `labels`, also when a <label> is around it.
  for (const label of [...Array.from((el as HTMLInputElement).labels ?? []), el.closest("label"), ...named]) {
    if (!label) continue;
    const r = label.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || getComputedStyle(label).visibility !== "visible") continue;
    const wide = Math.max(right, r.right) - Math.min(left, r.left);
    const high = Math.max(bottom, r.bottom) - Math.min(top, r.top);
    if (wide > window.innerWidth || high > window.innerHeight) continue;
    left = Math.min(left, r.left);
    top = Math.min(top, r.top);
    right = Math.max(right, r.right);
    bottom = Math.max(bottom, r.bottom);
  }
  return { left: own.left - left, top: own.top - top, right: right - own.right, bottom: bottom - own.bottom };
};

/** Where the element is now, a checkbox or a radio button with its label. */
async function elementPlace(page: Page, { element, called }: Target): Promise<Area> {
  const own = await element.boundingBox({ timeout: FIND_LIMIT_MS });
  const more = own && (await element.evaluate(labelsAround, undefined, { timeout: FIND_LIMIT_MS }));
  const box = more
    ? { x: own.x - more.left, y: own.y - more.top, width: own.width + more.left + more.right, height: own.height + more.top + more.bottom }
    : own;
  const { size, viewport } = await measure(page);
  const area = box && onPage({ ...box, x: box.x + viewport.x, y: box.y + viewport.y }, size);
  if (!box || !area) throw notVisible(called);
  return { wanted: box, area: withoutRounding(area, viewport), viewport };
}

/** Runs in the page: where it, and each box in it around `el`, is scrolled to. */
const scrolledTo = (el: Element | null) => {
  const boxes: { box: Element; left: number; top: number }[] = [];
  for (let at: Node | null = el; at; at = (at as Element).assignedSlot ?? at.parentNode ?? (at as Partial<ShadowRoot>).host ?? null) {
    if (at instanceof Element) boxes.push({ box: at, left: at.scrollLeft, top: at.scrollTop });
  }
  return { boxes, left: window.scrollX, top: window.scrollY };
};

/** Where `element` and what is around it is scrolled to: in its own document, and when that is a frame's, in those around the frame. */
async function placesAround(element: Locator): Promise<Array<JSHandle<ReturnType<typeof scrolledTo>>>> {
  const places = [await element.evaluateHandle(scrolledTo, undefined, { timeout: FIND_LIMIT_MS })];
  const handle = await element.elementHandle({ timeout: FIND_LIMIT_MS });
  for (let frame = await handle?.ownerFrame(); frame?.parentFrame(); frame = frame.parentFrame()) {
    const holder = (await frame.frameElement()) as ElementHandle<Element>;
    places.push(await holder.evaluateHandle(scrolledTo));
    void holder.dispose().catch(() => undefined);
  }
  void handle?.dispose().catch(() => undefined);
  return places;
}

/** Remember where the page, and what is in it around `element`, is scrolled to. The result scrolls it all back, and never rejects. */
async function rememberScroll(page: Page, element: Locator | undefined): Promise<() => Promise<void>> {
  const places = await withinReadLimit(element ? placesAround(element) : page.evaluateHandle(scrolledTo, null).then((all) => [all]), "measuring it");
  return async () => {
    const back = places.map((place) =>
      place.evaluate(({ boxes, left, top }) => {
        for (const was of boxes) {
          if (was.box.scrollLeft !== was.left || was.box.scrollTop !== was.top) was.box.scrollTo({ left: was.left, top: was.top, behavior: "instant" });
        }
        if (window.scrollX !== left || window.scrollY !== top) window.scrollTo({ left, top, behavior: "instant" });
      }),
    );
    await settlesWithin(Promise.all(back), SCROLL_BACK_LIMIT_MS);
    for (const place of places) void place.dispose().catch(() => undefined);
  };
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

function notVisible(called: string): Error {
  return new Error(
    `${called} is on the page but not visible, so there is nothing to zoom in on. Open the part of the page that shows it first, with act in the same session.`,
  );
}

/** An element to show, and what an error calls it. */
interface Target {
  element: Locator;
  called: string;
}

/** The element `target` names, once it is visible. */
async function visibleTarget(page: Page, target: ElementTarget): Promise<Target> {
  if (target.selector !== undefined) {
    const called = clipText(target.selector, 80);
    return { element: await firstVisible(page, target.selector, called), called };
  }
  const { selector, shown: called } = await locate(page, target, { limitMs: FIND_LIMIT_MS, findMs: FIND_LIMIT_MS, withoutList: true });
  return { element: await firstVisible(page, selector, called), called };
}

/** The first visible element that `selector` matches, once there is one. */
async function firstVisible(page: Page, selector: string, called: string): Promise<Locator> {
  const matches = page.locator(selector);
  const end = Date.now() + FIND_LIMIT_MS;
  for (;;) {
    const count = await withinReadLimit(matches.count(), "looking for the element");
    for (let i = 0; i < Math.min(count, MATCHES_LOOKED_AT); i++) {
      if (await withinReadLimit(matches.nth(i).isVisible(), "looking for the element")) return matches.nth(i);
    }
    if (Date.now() >= end) {
      if (count > 0) throw notVisible(called);
      throw new Error(
        `No element matches ${called}, so there is nothing to zoom in on. Check the selector against dom.summary; if the element appears later, pass it as wait_for too.`,
      );
    }
    await orCancelled(page.waitForTimeout(FIND_INTERVAL_MS));
  }
}
