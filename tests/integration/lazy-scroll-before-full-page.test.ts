/**
 * A full-page screenshot from `see` and `act` shows content that appears
 * only once it is scrolled into view.
 *
 * A full-page screenshot does not scroll the page. Images, lists and whole
 * sections that a page draws when they scroll into view were missing from
 * the screenshots of `see`, `act`, `extract` and the tools built on `see`,
 * with nothing in the result to say so. These tools now scroll down through
 * the page and back before a full-page screenshot, within the same limit as
 * an audit's scroll (100 steps of 400 px). A viewport screenshot does not
 * scroll. In `act` the page ends where it was, for the steps after it.
 *
 * The checks read the screenshot's pixels: the block further down turns red
 * when it scrolls into view, so a screenshot taken without the scroll shows
 * it white.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import sharp from "sharp";
import { chromium, type Browser, type Page } from "playwright";
import { tsImport } from "tsx/esm/api";

import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { scrollForLazyContent } from "../../src/core/lazy-scroll.js";

type LazyScrollModule = typeof import("../../src/core/lazy-scroll.js");

const TOP_PX = 3000;
const BLOCK_PX = 400;

// A page that ends, with a block that turns red when it scrolls into view.
// The fixed line at the top says where the page is scrolled to.
const ENDS = `<!doctype html><html><head><title>Lazy block</title></head>
<body style="margin:0;background:#fff">
<div id="pos" style="position:fixed;top:0;left:0;background:#fff">at 0</div>
<div style="height:${TOP_PX}px">top</div>
<div id="lazy" style="height:${BLOCK_PX}px;background:#fff">waiting</div>
<script>
const lazy = document.getElementById("lazy");
new IntersectionObserver((entries) => {
  if (entries[0].isIntersecting) {
    lazy.style.background = "rgb(255, 0, 0)";
    lazy.textContent = "loaded";
  }
}).observe(lazy);
window.addEventListener("scroll", () => {
  document.getElementById("pos").textContent = "at " + Math.round(window.scrollY);
});
</script></body></html>`;

// The same page, asking for smooth scrolling, with a link to a place 1500 px down.
const SMOOTH = ENDS.replace("</head>", "<style>html{scroll-behavior:smooth}</style></head>").replace(
  '<div id="pos"',
  '<a id="down" href="#mid" style="position:fixed;top:0;right:0">down</a>' +
    '<div id="mid" style="position:absolute;top:1500px;height:1px"></div><div id="pos"',
);

// Adds five 300 px rows whenever the visitor gets near the bottom.
const FEED = `<!doctype html><html><body style="margin:0"><div id="feed"></div><script>
const feed = document.getElementById("feed");
function more() {
  for (let i = 0; i < 5; i++) {
    const row = document.createElement("div");
    row.style.height = "300px";
    row.textContent = "row " + feed.children.length;
    feed.appendChild(row);
  }
}
more(); more();
window.addEventListener("scroll", () => {
  if (innerHeight + scrollY > document.documentElement.scrollHeight - 800) more();
});
</script></body></html>`;

let browser: Browser;
let server: http.Server;
let origin: string;
let workspace: string;

beforeAll(async () => {
  browser = await chromium.launch();
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    // A page that never gets further than its title.
    if (_req.url === "/no-body-yet") return void res.write("<!doctype html><title>Coming</title>");
    res.end(_req.url === "/smooth" ? SMOOTH : ENDS);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "lazy-scroll-one-shot-"));
}, 60_000);

afterAll(async () => {
  await browser?.close();
  server?.closeAllConnections();
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

/**
 * The colour of the screenshot at the middle of the block, found by its
 * place in the page: the PNG is as tall as the page, at any pixel ratio.
 */
async function blockColour(file: string): Promise<{ r: number; g: number; b: number }> {
  const img = sharp(file);
  const { width, height } = await img.metadata();
  const pageHeight = TOP_PX + BLOCK_PX;
  const x = Math.floor(width! / 2);
  const y = Math.floor((height! * (TOP_PX + BLOCK_PX / 2)) / pageHeight);
  const { data, info } = await img.raw().toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return { r: data[at]!, g: data[at + 1]!, b: data[at + 2]! };
}

function isRed(c: { r: number; g: number; b: number }): boolean {
  return c.r > 200 && c.g < 60 && c.b < 60;
}

async function pageWith(html: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.setContent(html);
  return page;
}

describe("see", () => {
  it("shows the block further down in a full-page screenshot", async () => {
    const r = await see({ url: `${origin}/`, artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.error).toBeUndefined();
    expect(r.screenshot).not.toBeNull();
    expect(r.screenshot!.height).toBeGreaterThanOrEqual(TOP_PX + BLOCK_PX);
    expect(isRed(await blockColour(r.screenshot!.path))).toBe(true);
  }, 60_000);

  it("does not scroll for a viewport screenshot", async () => {
    const r = await see({ url: `${origin}/`, artifactsRoot: workspace, timeoutMs: 15_000, fullPage: false });
    expect(r.error).toBeUndefined();
    expect(r.dom?.text_excerpt ?? "").toContain("waiting");
    expect(r.dom?.text_excerpt ?? "").not.toContain("loaded");
  }, 60_000);

  it("does not scroll when wait_for is given: the page is captured as it stands then", async () => {
    const r = await see({ url: `${origin}/`, artifactsRoot: workspace, timeoutMs: 15_000, waitFor: "load" });
    expect(r.error).toBeUndefined();
    expect(r.dom?.text_excerpt ?? "").toContain("waiting");
    expect(isRed(await blockColour(r.screenshot!.path))).toBe(false);
  }, 60_000);
});

describe("act", () => {
  it("shows the block in its final full-page screenshot", async () => {
    const r = await act({
      url: `${origin}/`,
      steps: [{ type: "wait", ms: 10 }],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(r.error).toBeUndefined();
    expect(r.screenshot).not.toBeNull();
    expect(isRed(await blockColour(r.screenshot!.path))).toBe(true);
  }, 60_000);

  it("shows the block in a full-page screenshot step and leaves the page where it was", async () => {
    const r = await act({
      url: `${origin}/`,
      steps: [
        { type: "scroll", delta_y: 1000 },
        { type: "screenshot", label: "after-scroll" },
      ],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
      // The final screenshot shows the viewport and does not scroll, so the
      // text read after it is where the screenshot step left the page.
      fullPage: false,
    });
    expect(r.error).toBeUndefined();
    const shot = r.steps[1]?.screenshot;
    expect(shot).toBeDefined();
    expect(isRed(await blockColour(shot!.path))).toBe(true);
    expect(r.dom?.text_excerpt ?? "").toContain("at 1000");
  }, 60_000);

  it("lets the page finish scrolling to a link's target before a screenshot step, and leaves it there", async () => {
    const r = await act({
      url: `${origin}/smooth`,
      steps: [
        { type: "click", selector: "#down" },
        { type: "screenshot", label: "after-link" },
      ],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
      fullPage: false,
    });
    expect(r.error).toBeUndefined();
    expect(isRed(await blockColour(r.steps[1]!.screenshot!.path))).toBe(true);
    expect(r.dom?.text_excerpt ?? "").toContain("at 1500");
  }, 60_000);
});

describe("scrollForLazyContent", () => {
  it("ends where the page was, or at the top when asked", async () => {
    const page = await pageWith(ENDS);
    try {
      await page.evaluate(() => window.scrollTo(0, 1000));
      expect(await scrollForLazyContent(page, { returnTo: "start" })).toBe("reached-end");
      expect(await page.evaluate(() => window.scrollY)).toBe(1000);
      expect(await page.evaluate(() => document.getElementById("lazy")!.textContent)).toBe("loaded");

      expect(await scrollForLazyContent(page, { returnTo: "top" })).toBe("reached-end");
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("scrolls at once on a page that asks for smooth scrolling", async () => {
    const page = await pageWith(SMOOTH);
    try {
      await page.evaluate(() => window.scrollTo({ top: 1000, behavior: "instant" }));
      const scrolled: number[] = [];
      await page.exposeFunction("recordScroll", (y: number) => scrolled.push(y));
      await page.evaluate(() =>
        window.addEventListener("scroll", () =>
          (window as unknown as { recordScroll(y: number): void }).recordScroll(window.scrollY),
        ),
      );
      expect(await scrollForLazyContent(page, { returnTo: "start" })).toBe("reached-end");
      expect(await page.evaluate(() => document.getElementById("lazy")!.textContent)).toBe("loaded");
      expect(await page.evaluate(() => window.scrollY)).toBe(1000);
      // Every step lands where it was asked to, 400 px on from the last, or
      // at the bottom: the page is never caught partway through an animation.
      const bottom = Math.max(...scrolled);
      expect(scrolled.filter((y) => (y - 1000) % 400 !== 0 && y !== bottom)).toEqual([]);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("lets a smooth scroll the page is making finish, and returns to where it ends", async () => {
    const page = await pageWith(SMOOTH);
    try {
      // The page's own scroll, still on its way to 1000 when the call starts.
      await page.evaluate(() => {
        setTimeout(() => window.scrollBy(0, 1000), 0);
      });
      expect(await scrollForLazyContent(page, { returnTo: "start" })).toBe("reached-end");
      expect(await page.evaluate(() => window.scrollY)).toBe(1000);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("stops on a page that keeps adding content", async () => {
    const page = await pageWith(FEED);
    try {
      const started = Date.now();
      expect(await scrollForLazyContent(page, { returnTo: "start" })).toBe("step-limit");
      // 100 steps of 100 ms, then the 400 ms and 600 ms settles.
      expect(Date.now() - started).toBeLessThan(16_000);
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    } finally {
      await page.close();
    }
  }, 60_000);

  it("ends on a page that has no body yet", async () => {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    try {
      await page.goto(`${origin}/no-body-yet`, { waitUntil: "commit" });
      await page.waitForFunction(() => document.title === "Coming");
      expect(await page.evaluate(() => document.body === null)).toBe(true);
      expect(await scrollForLazyContent(page, { returnTo: "start" })).toBe("reached-end");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("reports a page that closed instead of throwing", async () => {
    const page = await pageWith(ENDS);
    await page.close();
    expect(await scrollForLazyContent(page, { returnTo: "start" })).toBe("failed");
  }, 30_000);

  // tsx compiles with esbuild's keepNames, which wraps a function assigned to
  // a name in `__name(...)`; inside the page `__name` does not exist.
  it("runs when loaded the way the tsx entry points load it", async () => {
    const mod = (await tsImport("../../src/core/lazy-scroll.ts", import.meta.url)) as LazyScrollModule;
    const page = await pageWith(ENDS);
    try {
      await page.evaluate(() => window.scrollTo(0, 700));
      expect(await mod.scrollForLazyContent(page, { returnTo: "start" })).toBe("reached-end");
      expect(await page.evaluate(() => window.scrollY)).toBe(700);
      expect(await page.evaluate(() => document.getElementById("lazy")!.textContent)).toBe("loaded");
    } finally {
      await page.close();
    }
  }, 30_000);
});
