/**
 * The screenshot and the page reads of one result describe the same page,
 * with real Chromium.
 *
 * - A result's title, screenshot and text were read one after the other,
 *   and since a full-page screenshot is preceded by a scroll through the
 *   page, seconds apart. A page that changed in between gave a result whose
 *   parts disagreed, with nothing to say so. The address and title are now
 *   read with the screenshot, and a page whose address, title or content
 *   changed before the last read is flagged `may_still_be_loading: true`.
 *   Attribute changes are not counted: a full-page screenshot fires a resize
 *   event and restyles text fields, so a finished page would be flagged.
 * - `overflow-x: hidden` on both `html` and `body` hid a page's overflow
 *   from `layout`, while the full-page capture still showed it, without a
 *   viewport capture. Set on only one of them, the overflow was reported.
 *   All three now report it, with the viewport capture.
 * - Three elements with "placeholder", "loading" or "skeleton" in a class
 *   name held a finished page as loading for the whole budget, also when
 *   they held text. Such an element now counts only when it is empty or
 *   animates.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type Page } from "playwright";
import { tsImport } from "tsx/esm/api";

import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { waitForPageStable } from "../../src/core/page-stability.js";

type CaptureModule = typeof import("../../src/core/page-capture.js");
type StabilityModule = typeof import("../../src/core/page-stability.js");

const doc = (title: string, body: string, head = ""): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>${head}</head><body>${body}</body></html>`;

/** A number in `#t` that starts counting up every 10 ms when `start()` runs. */
const TICKER = `<p id="t">0</p><script>
let ticking = false;
const start = () => {
  if (ticking) return;
  ticking = true;
  let n = 0;
  setInterval(() => { document.getElementById("t").textContent = String(++n); }, 10);
};
</script>`;

const WIDE = `<div style="width:2000px;height:300px;background:#c00">wide</div><p>After the wide block.</p>`;

const PLACEHOLDER_STYLE = `<style>
.image-placeholder { height: 120px; margin: 8px 0; background: #e5e7eb; }
.pulse { animation: pulse 1s ease-in-out infinite; }
.shimmer-after { position: relative; overflow: hidden; }
.shimmer-after::after { content: ""; position: absolute; inset: 0; animation: slide 1s linear infinite;
  background: linear-gradient(90deg, transparent, rgba(255,255,255,.6), transparent); }
@keyframes pulse { 50% { opacity: .5; } }
@keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
</style>`;

const CAPTIONS = ["The harbour at dawn", "The market at noon", "The bridge at night"];
const placeholders = (cls: string): string =>
  CAPTIONS.map((c) => `<div class="image-placeholder ${cls}">${c}</div>`).join("");

const PAGES: Record<string, string> = {
  // Quiet while the page settles; the scroll before a full-page screenshot
  // starts a counter that changes the text from then on.
  "/scroll-ticker": doc(
    "Scroll ticker",
    `<h1>Scores</h1>${TICKER}<div style="height:3000px"></div><script>addEventListener("scroll", start);</script>`,
  ),
  // The title changes every 10 ms; nothing in the body does.
  "/title-ticker": doc(
    "Unread 0",
    `<h1>Inbox</h1><script>let k = 0; setInterval(() => { document.title = "Unread " + (++k); }, 10);</script>`,
  ),
  // The address changes every 20 ms; nothing in the page does.
  "/url-ticker": doc(
    "Address ticker",
    `<h1>Search</h1><script>let k = 0; setInterval(() => { history.replaceState(null, "", "?n=" + (++k)); }, 20);</script>`,
  ),
  // A button that starts the counter.
  "/click-ticker": doc("Click ticker", `<h1>Live</h1>${TICKER}<button id="go" onclick="start()">Go</button>`),
  // A finished page that restyles itself on resize and has text fields:
  // a full-page screenshot fires a resize event and sets a style on the
  // fields, which changes attributes but not content.
  "/quiet": doc(
    "Quiet",
    `<h1>Contact</h1><form><input name="email"><textarea name="msg"></textarea></form>
<p>We reply within a day.</p>
<script>addEventListener("resize", () => {
  document.body.classList.toggle("resized");
  document.body.style.setProperty("--width", innerWidth + "px");
});</script>`,
  ),
  // Updates its address as it is scrolled, as a table of contents does.
  "/scrollspy": doc(
    "Guide",
    `<h1>Guide</h1><div style="height:3000px"></div>
<script>addEventListener("scroll", () => { history.replaceState(null, "", "#at-" + Math.round(scrollY / 400)); });</script>`,
  ),
  "/hidden-body": doc("Hidden on body", WIDE, "<style>body{overflow-x:hidden}</style>"),
  "/hidden-html": doc("Hidden on html", WIDE, "<style>html{overflow-x:hidden}</style>"),
  "/hidden-both": doc("Hidden on both", WIDE, "<style>html,body{overflow-x:hidden}</style>"),
  "/wide": doc("Wide", WIDE),
  "/hidden-both-axes": doc("Hidden", WIDE, "<style>body{overflow:hidden}</style>"),
  "/clipped": doc("Clipped", WIDE, "<style>html{overflow-x:clip}</style>"),
  "/body-scrolls": doc("Body scrolls", WIDE, "<style>html{overflow-x:hidden}body{overflow-x:auto}</style>"),
  "/html-scrolls": doc("Html scrolls", WIDE, "<style>html{overflow-x:auto}</style>"),
  "/captioned-placeholders": doc("Gallery", `<h1>Gallery</h1>${placeholders("")}`, PLACEHOLDER_STYLE),
  "/pulsing-placeholders": doc("Gallery", `<h1>Gallery</h1>${placeholders("pulse")}`, PLACEHOLDER_STYLE),
};

let server: http.Server;
let origin: string;
let workspace: string;
let browser: Browser;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const body = PAGES[new URL(req.url ?? "/", "http://x").pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(body ?? "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "capture-consistency-"));
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const at = (p: string): string => `${origin}${p}`;

/** Width from the PNG header of the file on disk. */
const fileWidth = (file: string): number => fs.readFileSync(file).subarray(0, 24).readUInt32BE(16);

describe("a page that changes while it is captured is flagged", () => {
  it("see: content that starts changing after the page settled, during the scroll before the screenshot", async () => {
    const r = await see({ url: at("/scroll-ticker"), artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);

  it("see: a title that changes, with the default wait", async () => {
    const r = await see({ url: at("/title-ticker"), artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);

  it("see: an address that changes, with the default wait", async () => {
    const r = await see({ url: at("/url-ticker"), artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);

  it("act: content a step set changing, at the final capture", async () => {
    const r = await act({
      url: at("/click-ticker"),
      steps: [{ type: "click", selector: "#go" }],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);
});

describe("an explicit wait_for keeps the field absent, as documented", () => {
  it("see and act with wait_for on a page that keeps changing", async () => {
    const s = await see({ url: at("/url-ticker"), waitFor: "load", artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(s.status).toBe("ok");
    expect("may_still_be_loading" in s).toBe(false);

    const a = await act({
      url: at("/click-ticker"),
      steps: [{ type: "click", selector: "#go" }],
      waitFor: "load",
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(a.status).toBe("ok");
    expect("may_still_be_loading" in a).toBe(false);
  }, 60_000);
});

describe("a page that does not change is not flagged", () => {
  it("a finished page that restyles itself on resize and has text fields", async () => {
    const r = await see({ url: at("/quiet"), artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("We reply within a day.");
    expect("may_still_be_loading" in r).toBe(false);

    const a = await act({
      url: at("/quiet"),
      steps: [{ type: "screenshot", label: "form" }],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(a.status).toBe("ok");
    expect("may_still_be_loading" in a).toBe(false);
  }, 60_000);

  it("a page that updates its address as it is scrolled reports the address it was captured at", async () => {
    const r = await see({ url: at("/scrollspy"), artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.url_final).toBe(at("/scrollspy#at-0"));
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);
});

describe("overflow-x: hidden on html, on body or on both: the same layout", () => {
  it.each(["/hidden-body", "/hidden-html", "/hidden-both"])("%s", async (p) => {
    const r = await see({
      url: at(p),
      viewport: { width: 1280, height: 800 },
      waitFor: "load",
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(r.status).toBe("ok");
    expect(r.layout).toMatchObject({ viewport_width: 1280, horizontal_overflow: true });
    expect(r.layout!.scroll_width).toBeGreaterThanOrEqual(2000);
    // The full-page capture shows the cut-off content; the viewport capture
    // is what a visitor sees.
    expect(r.screenshot!.width).toBeGreaterThanOrEqual(2000);
    const viewportShot = r.layout!.viewport_screenshot;
    expect(viewportShot).toMatchObject({ width: 1280, height: 800 });
    expect(fileWidth(viewportShot!.path)).toBe(1280);
  }, 30_000);
});

describe("layout.horizontal_scrollable: whether a visitor can scroll sideways to the rest", () => {
  it.each([
    ["/wide", true],
    ["/html-scrolls", true],
    ["/body-scrolls", true],
    ["/hidden-body", false],
    ["/hidden-html", false],
    ["/hidden-both", false],
    ["/hidden-both-axes", false],
    ["/clipped", false],
  ] as const)("%s: %s, as the mouse wheel finds it", async (p, scrollable) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(at(p));
      await page.mouse.move(200, 100);
      await page.mouse.wheel(400, 0);
      await page.waitForTimeout(300);
      const moved = await page.evaluate(() => window.scrollX + document.body.scrollLeft);
      expect(moved > 0).toBe(scrollable);
    } finally {
      await page.close();
    }
    const r = await see({ url: at(p), viewport: { width: 1280, height: 800 }, waitFor: "load", artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.layout).toMatchObject({ horizontal_overflow: true, horizontal_scrollable: scrollable });
  }, 30_000);

  it("is absent on a page no wider than the window", async () => {
    const r = await see({ url: at("/quiet"), waitFor: "load", artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.layout).toMatchObject({ horizontal_overflow: false });
    expect(r.layout).not.toHaveProperty("horizontal_scrollable");
  }, 30_000);
});

describe("placeholder class names on finished content", () => {
  it("three captioned image placeholders do not hold the page as loading", async () => {
    const r = await see({ url: at("/captioned-placeholders"), artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.dom?.text_excerpt).toContain("The bridge at night");
    expect("may_still_be_loading" in r).toBe(false);
  }, 30_000);

  it("three that pulse still do, text or not", async () => {
    const r = await see({ url: at("/pulsing-placeholders"), artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  }, 30_000);

  /** The content-readiness phase alone, on a page with `body`. */
  async function contentReady(body: string, mod: Pick<StabilityModule, "waitForPageStable"> = { waitForPageStable }) {
    const page = await browser.newPage();
    try {
      await page.setContent(doc("Gallery", body, PLACEHOLDER_STYLE));
      const r = await mod.waitForPageStable(page, {
        skipNetwork: true,
        skipDom: true,
        skipHydration: true,
        contentReadyTimeout: 300,
      });
      return r.contentReady;
    } finally {
      await page.close();
    }
  }

  it("an animation on ::after counts as the element's own", async () => {
    expect(await contentReady(placeholders(""))).toBe(true);
    expect(await contentReady(placeholders("shimmer-after"))).toBe(false);
    expect(await contentReady(placeholders("pulse"))).toBe(false);
    // Empty ones count, still or not.
    expect(await contentReady(`<div class="skeleton"></div>`.repeat(3))).toBe(false);
  }, 30_000);

  it("the same, with the check loaded through tsx", async () => {
    const mod = (await tsImport("../../src/core/page-stability.ts", import.meta.url)) as StabilityModule;
    expect(await contentReady(placeholders(""), mod)).toBe(true);
    expect(await contentReady(placeholders("pulse"), mod)).toBe(false);
  }, 30_000);
});

describe("the change count, loaded through tsx", () => {
  // tsx wraps a function assigned to a name in `__name(...)`, which does
  // not exist in the page; the count must still start and be read there.
  it("sees a page that changes, and not one that does not", async () => {
    const mod = (await tsImport("../../src/core/page-capture.ts", import.meta.url)) as CaptureModule;
    const check = async (page: Page, run: () => Promise<void>): Promise<boolean> => {
      const start = await mod.startCaptureWatch(page, { url: page.url(), title: await page.title() });
      expect(start.changes).not.toBeNull();
      await run();
      return mod.changedSinceCaptureStart(page, start);
    };
    const page = await browser.newPage();
    try {
      await page.goto(at("/click-ticker"));
      expect(await check(page, () => page.waitForTimeout(100))).toBe(false);
      expect(await check(page, async () => {
        await page.click("#go");
        await page.waitForTimeout(100);
      })).toBe(true);
    } finally {
      await page.close();
    }
  }, 30_000);
});
