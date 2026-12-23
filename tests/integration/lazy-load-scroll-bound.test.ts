/**
 * The scroll that loads lazy content before an audit's screenshots ends.
 *
 * Before an audit photographs a page in segments it scrolls to the bottom so
 * that lazy images and lists load. That scroll ran until it passed the
 * bottom of the page, and a feed that adds content as it is scrolled has no
 * bottom: the scroll ran until the unit's ten-minute deadline and the unit
 * failed. It now stops after a fixed number of steps, and the wait for it
 * ends on PixelCheck's side too, for a page that stops the scroll's timer.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser } from "playwright";

import { Recorder } from "../../src/core/recorder.js";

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

// A long page whose script replaces setInterval, so the scroll never steps.
const NO_TIMER = `<!doctype html><html><body style="margin:0">
<div style="height:6000px">tall</div>
<script>window.setInterval = () => 0;</script>
</body></html>`;

// A long page that is busy: every tick of a timer it is given waits 400 ms
// first, so the 100 steps take far longer than PixelCheck waits for them.
const BUSY = `<!doctype html><html><body style="margin:0">
<div style="height:60000px">tall</div>
<script>
const realSetInterval = window.setInterval;
window.setInterval = (fn, ms) => realSetInterval(() => {
  const end = Date.now() + 400;
  while (Date.now() < end) {}
  fn();
}, ms);
</script></body></html>`;

// A page that ends, with an image that only loads when scrolled to.
const ENDS = `<!doctype html><html><body style="margin:0">
<div style="height:3000px">top</div>
<div id="lazy" style="height:200px">waiting</div>
<script>
new IntersectionObserver((entries) => {
  if (entries[0].isIntersecting) document.getElementById("lazy").textContent = "loaded";
}).observe(document.getElementById("lazy"));
</script></body></html>`;

let browser: Browser;
const dirs: string[] = [];

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

async function capture(
  html: string,
): Promise<{ ms: number; segments: number; height: number; text: string; scrollY: number; movedAfter: number }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lazy-scroll-"));
  dirs.push(dir);
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  try {
    await page.setContent(html);
    const recorder = new Recorder(page, dir);
    const started = Date.now();
    const shot = await recorder.screenshotSegments("feed");
    const ms = Date.now() - started;
    const height = await page.evaluate(() => document.documentElement.scrollHeight);
    const text = await page.evaluate(() => document.body.innerText);
    const scrollY = await page.evaluate(() => window.scrollY);
    // Whether anything still scrolls the page once the capture is done.
    await page.waitForTimeout(1_500);
    const movedAfter = (await page.evaluate(() => window.scrollY)) - scrollY;
    return { ms, segments: shot.segments.length, height, text, scrollY, movedAfter };
  } finally {
    await page.close();
  }
}

describe("the scroll before an audit's segment screenshots", () => {
  it("stops on a page that keeps adding content", async () => {
    const r = await capture(FEED);
    // 100 steps of 100 ms, the 400 ms and 600 ms settles, then the shots.
    expect(r.ms).toBeLessThan(25_000);
    expect(r.segments).toBeGreaterThan(0);
    // 100 steps of 400 px: the feed grew as far as the scroll went, no further.
    expect(r.height).toBeGreaterThan(30_000);
    expect(r.height).toBeLessThan(60_000);
  }, 60_000);

  it("stops waiting for a page that stopped the scroll's timer", async () => {
    const r = await capture(NO_TIMER);
    expect(r.ms).toBeLessThan(30_000);
    expect(r.segments).toBeGreaterThan(0);
    expect(r.scrollY).toBe(0);
  }, 60_000);

  it("stops the scroll on a busy page when the wait for it ends first", async () => {
    const r = await capture(BUSY);
    // 15 s of waiting, then the shots. A scroll left running keeps the page
    // busy until its 100 steps are done, about 40 s.
    expect(r.ms).toBeLessThan(32_000);
    expect(r.segments).toBeGreaterThan(0);
    expect(r.movedAfter).toBe(0);
  }, 90_000);

  it("still scrolls a page that ends all the way down and back", async () => {
    const r = await capture(ENDS);
    expect(r.text).toContain("loaded");
    expect(r.scrollY).toBe(0);
    expect(r.ms).toBeLessThan(10_000);
  }, 30_000);
});
