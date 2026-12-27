/**
 * The size of a page and the screen it is on.
 *
 * Playwright sets them when it opens a page (a window of 390 x 844, a pixel
 * ratio of 3, a phone), and a picture that it takes leaves them alone. One
 * taken through our own connection (page-connection.ts) does not by itself:
 *
 *  - When such a picture is done, Chromium puts back what the connection
 *    that took it had set. With one that had set nothing, the page is on a
 *    screen of 800 x 600 with the pixel ratio of the machine from then on:
 *    Playwright does not set again what it has set already.
 *  - When a page goes to another address, Chromium sets again what each
 *    connection had set, ours last, however long ago that was.
 *
 * So before a picture, our connection sets what the page has already, which
 * the page does not notice. And a page that is open gets another size only
 * from `resizePage`, which keeps our connection up to date.
 */
import type { CDPSession, Page } from "playwright";

import { connectionTo } from "./page-connection.js";
import { withinReadLimit } from "./page-read-limit.js";

interface Size {
  width: number;
  height: number;
}

/** What Chromium is told of a page's window and screen. */
interface Screen extends Size {
  deviceScaleFactor: number;
  mobile: boolean;
  screenWidth: number;
  screenHeight: number;
  screenOrientation: { type: "portraitPrimary" | "landscapePrimary"; angle: number };
}

/** What our connection to a page has set; nothing for a page that no picture was taken of. */
const ours = new WeakMap<Page, Screen>();

/** Give an open page another size. */
export async function resizePage(page: Page, size: Size): Promise<void> {
  await page.setViewportSize(size);
  const before = ours.get(page);
  if (!before) return;
  // As Playwright does it: the screen is as large as the page, and that of a phone turns with it.
  const onItsSide = before.mobile && size.width > size.height;
  const screen: Screen = {
    ...before,
    ...size,
    screenWidth: size.width,
    screenHeight: size.height,
    screenOrientation: { type: before.mobile && !onItsSide ? "portraitPrimary" : "landscapePrimary", angle: onItsSide ? 90 : 0 },
  };
  ours.set(page, screen);
  await (await connectionTo(page)).send("Emulation.setDeviceMetricsOverride", screen);
}

/**
 * A picture of `area`, in page pixels, drawn `scale` times its size. Only
 * Chromium can. The page does not notice it when the area is all `inView`.
 * For another one Chromium gives the page's window another size for a moment,
 * as for a screenshot of a whole page, and the page is told of that.
 */
export async function captureArea(page: Page, area: Size & { x: number; y: number }, scale: number, inView: boolean): Promise<Buffer> {
  const cdp = await connectionTo(page);
  const { enlarged, ...screen } = await withinReadLimit(screenOf(cdp), "measuring it");
  const size = page.viewportSize();
  // Without a size of its own, a page has that of its window and the screen of the machine.
  const set = size && { ...size, ...screen };
  if (set) {
    ours.set(page, set);
    await withinReadLimit(cdp.send("Emulation.setDeviceMetricsOverride", set), "measuring it");
  }
  const clip = {
    x: area.x * enlarged,
    y: area.y * enlarged,
    width: area.width * enlarged,
    height: area.height * enlarged,
    scale: scale / enlarged / screen.deviceScaleFactor,
  };
  const shot = cdp
    .send("Page.captureScreenshot", { format: "png", clip, captureBeyondViewport: !inView })
    .finally(async () => {
      // Of a busy page it can take longer than the call that wanted it, and the page can have got another size since.
      const now = ours.get(page);
      if (now && now !== set) await cdp.send("Emulation.setDeviceMetricsOverride", now).catch(() => undefined);
    });
  return Buffer.from((await withinReadLimit(shot, "taking the close-up")).data, "base64");
}

/** The screen a page has now, and how much larger than usual the browser is set to show pages. */
async function screenOf(cdp: CDPSession): Promise<Omit<Screen, "width" | "height"> & { enlarged: number }> {
  // Read where the page's own scripts cannot answer in its place.
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id });
  const { result } = await cdp.send("Runtime.evaluate", {
    contextId: executionContextId,
    expression: "[devicePixelRatio, screen.width, screen.height, screen.orientation.type, screen.orientation.angle]",
    returnByValue: true,
  });
  const [pixelRatio, screenWidth, screenHeight, type, angle] = result.value as [number, number, number, string, number];
  const enlarged = (await cdp.send("Page.getLayoutMetrics")).visualViewport.zoom ?? 1;
  return {
    enlarged,
    // What a page reads as its pixel ratio has both in it.
    deviceScaleFactor: pixelRatio / enlarged,
    // Playwright turns only the screen of a phone: upright at 0 degrees, on its side at 90. Any other is on its side at 0.
    mobile: type === "portrait-primary" || angle !== 0,
    screenWidth,
    screenHeight,
    screenOrientation: { type: type === "portrait-primary" ? "portraitPrimary" : "landscapePrimary", angle },
  };
}
