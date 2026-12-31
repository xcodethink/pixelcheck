/**
 * `see` with `zoom`: a close-up of one element or area, in a real browser.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium } from "playwright";

import { openPageInSession } from "../../src/core/browser/open-page.js";
import { see, type SeeOptions } from "../../src/core/primitives/see.js";
import { SeeResultSchema } from "../../src/core/result-schema.js";
import { ZOOM_MAX_EDGE } from "../../src/core/zoom.js";

const page = (card: string): string => `<!doctype html><style>
  * { box-sizing: border-box } body { margin: 0; font: 10px/12px Arial }
  .price { position: absolute; left: 40px; top: 30px; width: 100px; height: 20px; background: #f00 }
  .far { position: absolute; left: 40px; top: 3000px; width: 120px; height: 40px; background: #00f }
  .wide { position: absolute; left: 0; top: 1200px; width: 1000px; height: 200px; background: #0a0 }
  .huge { position: absolute; left: 0; top: 4000px; width: 1200px; height: 2000px; background: #0aa }
  .late { position: absolute; left: 300px; top: 30px; width: 50px; height: 20px; background: #a0a }
  .scroller { position: absolute; left: 400px; top: 30px; width: 100px; height: 50px; overflow: auto }
  .scroller i { display: block; height: 400px } .inner { height: 20px; background: #fa0 }
  form { position: absolute; left: 40px; top: 100px; width: 300px; height: 40px }
  .top { position: fixed; left: 0; top: 0; width: 100%; height: 10px; background: #888 }
  </style><title>Zoom</title><div class="top"></div>
  <div class="price" hidden></div><div class="price">$19.90</div><div class="far"></div><div class="wide"></div><div class="huge"></div>
  <div class="gone" style="display: none">not shown</div>
  <div class="loose" style="display: contents"><p style="position: absolute; left: 700px; top: 200px">in it</p></div>
  <div class="moving" style="position: absolute; left: 700px; top: 260px; width: 20px; height: 20px; animation: to-and-fro 1s linear infinite alternate"></div>
  <style>@keyframes to-and-fro { to { transform: translateX(300px) } }</style>
  <img class="lazy" loading="lazy" src="/slow.svg" style="position: absolute; left: 600px; top: 5800px; width: 60px; height: 40px">
  <div class="scroller"><i></i><div class="inner"></div></div>
  <form><input name="card-number" autocomplete="cc-number" value="${card}"></form>
  <div style="position: absolute; left: 40px; top: 300px; width: 400px; height: 60px">
    <input type="checkbox" id="protect" style="position: absolute; left: 0; top: 4px; width: 13px; height: 13px; margin: 0">
    <label for="protect" style="position: absolute; left: 30px; top: 0; width: 200px; height: 40px">Until cancelled in writing</label>
    <button role="switch" id="mail" style="position: absolute; left: 250px; top: 0; width: 20px; height: 10px; padding: 0; border: 0"></button>
    <label for="mail" style="position: absolute; left: 280px; top: 0; width: 60px; height: 12px">Offers</label>
  </div>
  <input type="checkbox" id="tall" style="position: absolute; left: 500px; top: 300px; width: 13px; height: 13px; margin: 0">
  <label for="tall" style="position: absolute; left: 520px; top: 300px; width: 10px; height: 900px"></label>
  <label style="position: absolute; left: 40px; top: 400px; width: 150px; height: 20px"><span id="made" role="checkbox" tabindex="0" style="position: absolute; left: 0; top: 0; width: 12px; height: 12px"></span></label>
  <span id="news" role="switch" tabindex="0" aria-labelledby="none news-label" style="position: absolute; left: 40px; top: 440px; width: 12px; height: 12px"></span>
  <span id="news-label" style="position: absolute; left: 60px; top: 440px; width: 80px; height: 14px">News</span>
  <label for="town" style="position: absolute; left: 600px; top: 300px; width: 60px; height: 20px">Town</label>
  <input id="town" style="position: absolute; left: 700px; top: 300px; width: 60px; height: 20px">
  <script>setTimeout(() => document.body.insertAdjacentHTML("beforeend", '<div class="late"></div>'), 2000)</script>`;

let server: http.Server;
let base: string;
let workspace: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/slow.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" });
      setTimeout(() => res.end('<svg xmlns="http://www.w3.org/2000/svg" width="60" height="40"><rect width="60" height="40" fill="#0f0"/></svg>'), 1_000);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page(req.url === "/b" ? "5555555555554444" : "4111111111111111"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "see-zoom-"));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const look = (zoom: SeeOptions["zoom"], more: Partial<SeeOptions> = {}) => see({ url: `${base}/a`, artifactsRoot: workspace, zoom, ...more });

/** The colour in the middle of an image, as "r,g,b". */
async function middle(file: string): Promise<string> {
  const { data, info } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return [...data.subarray(at, at + 3)].join(",");
}

describe("see with zoom", () => {
  it("shows the first visible match at twice its size, without the page summary", async () => {
    const r = await look({ selector: ".price" });
    expect(SeeResultSchema.parse(r)).toBeTruthy();
    expect(r.status).toBe("ok");
    expect(r.zoom).toEqual({ selector: ".price", x: 40, y: 30, width: 100, height: 20, scale: 2 });
    expect(r.screenshot).toMatchObject({ width: 200, height: 40 });
    expect(await middle(r.screenshot!.path)).toBe("255,0,0");
    expect(r.dom).toBeNull();
    expect(r.layout).toBeUndefined();
    expect(r.title).toBe("Zoom");
  }, 60_000);

  it("draws the text at that size instead of enlarging its pixels", async () => {
    const [one, two] = [await look({ selector: ".price", scale: 1 }), await look({ selector: ".price", scale: 2 })];
    const enlarged = await sharp(one.screenshot!.path).resize({ width: 200, kernel: "nearest" }).removeAlpha().raw().toBuffer();
    const drawn = await sharp(two.screenshot!.path).removeAlpha().raw().toBuffer();
    expect(drawn.length).toBe(enlarged.length);
    expect(drawn.equals(enlarged)).toBe(false);
  }, 60_000);

  it("scrolls to an element further down, or inside a scrolled box", async () => {
    const far = await look({ selector: ".far" });
    expect(far.zoom).toMatchObject({ x: 40, y: 3000, width: 120, height: 40, scale: 2 });
    expect(await middle(far.screenshot!.path)).toBe("0,0,255");
    const inner = await look({ selector: ".inner" });
    expect(await middle(inner.screenshot!.path)).toBe("255,170,0");
    // An image that starts to load once it is in view.
    const lazy = await look({ selector: ".lazy" });
    expect(await middle(lazy.screenshot!.path)).toBe("0,255,0");
  }, 60_000);

  it("shows what one ticks with its label, which says what it is", async () => {
    expect((await look({ selector: "#protect" })).zoom).toEqual({ selector: "#protect", x: 40, y: 300, width: 230, height: 40, scale: 2 });
    expect((await look({ find: { role: "switch", name: "Offers" } })).zoom).toMatchObject({ x: 290, y: 300, width: 90, height: 12 });
    // One made of a <span>, in its label or named by another element.
    expect((await look({ selector: "#made" })).zoom).toMatchObject({ x: 40, y: 400, width: 150, height: 20 });
    expect((await look({ selector: "#news" })).zoom).toMatchObject({ x: 40, y: 440, width: 100, height: 14 });
    // One larger than the window, and the label of a field one types in, are not part of it.
    expect((await look({ selector: "#tall" })).zoom).toMatchObject({ x: 500, y: 300, width: 13, height: 13 });
    expect((await look({ selector: "#town" })).zoom).toMatchObject({ x: 700, y: 300, width: 60, height: 20 });
  }, 60_000);

  it("shows an area given in page pixels, cut to the page", async () => {
    const r = await look({ region: { x: 30, y: 2990, width: 100, height: 50 } });
    expect(r.zoom).toEqual({ x: 30, y: 2990, width: 100, height: 50, scale: 2 });
    expect(await middle(r.screenshot!.path)).toBe("0,0,255");
    const cut = await look({ region: { x: 1200, y: 0, width: 400, height: 100 } });
    expect(cut.zoom).toMatchObject({ x: 1200, width: 80, height: 100, note: "Only 80x100 px of 400x100 px is shown: the rest is outside the page." });
    const outside = await look({ region: { x: 0, y: 90_000, width: 10, height: 10 } });
    expect(outside).toMatchObject({ status: "error", screenshot: null });
    expect(outside.error).toMatch(/^zoom\.region is outside the page: it starts at x 0, y 90000, and the page is 1280x6000 px/);
  }, 60_000);

  it("is at most 1568 px a side, and says what that leaves out", async () => {
    const wide = await look({ selector: ".wide" });
    expect(wide.screenshot).toMatchObject({ width: 1560, height: 312 });
    expect(wide.zoom).toMatchObject({ width: 1000, height: 200, scale: 1.56 });
    expect(wide.zoom!.note).toBe("Shown at 1.56 times its size, not 2: an image is at most 1568 px a side.");
    const huge = await look({ selector: ".huge" });
    expect(huge.screenshot!.height).toBe(ZOOM_MAX_EDGE);
    expect(huge.zoom).toMatchObject({ y: 4000, width: 1200, height: ZOOM_MAX_EDGE, scale: 1 });
    expect(huge.zoom!.note).toMatch(/^Only 1200x1568 px of 1200x2000 px is shown; pass another region for the rest\./);
    expect(await middle(huge.screenshot!.path)).toBe("0,170,170");
  }, 60_000);

  it("tells an element that is not there from one that is not visible, has no size or does not keep still", async () => {
    const none = await look({ selector: ".nothing" });
    expect(none).toMatchObject({ status: "error", screenshot: null });
    expect(none.zoom).toBeUndefined();
    expect(none.error).toMatch(/^No element matches \.nothing, so there is nothing to zoom in on\./);
    const hidden = await look({ selector: ".gone" });
    expect(hidden.status).toBe("error");
    expect(hidden.error).toMatch(/^\.gone is on the page but not visible/);
    const loose = await look({ selector: ".loose" });
    expect(loose.error).toBe(".loose has no size of its own, only what is in it has: it is not drawn (display: contents). Name an element inside it.");
    const moving = await look({ selector: ".moving" });
    expect(moving.error).toBe(".moving did not stay in one place for 3 s, so it was not scrolled to: it may be moving. Pass a region in place of the selector.");
    const wrong = await look({ selector: "div[[" });
    expect(wrong.status).toBe("error");
    expect(wrong.error).toContain("div[[");
  }, 60_000);

  it("finds an element that appears a little later", async () => {
    const r = await look({ selector: ".late" });
    expect(r.status).toBe("ok");
    expect(await middle(r.screenshot!.path)).toBe("170,0,170");
  }, 60_000);

  it("masks sensitive fields in the area", async () => {
    const zoom = { selector: "form" };
    const a = await look(zoom);
    const b = await look(zoom, { url: `${base}/b` });
    expect(a.status).toBe("ok");
    // Two card numbers of the same length look the same.
    expect(a.screenshot!.sha256).toBe(b.screenshot!.sha256);
    process.env.AUDIT_REDACT_INPUTS = "0";
    try {
      const shown = await look(zoom);
      expect(shown.screenshot!.sha256).not.toBe(a.screenshot!.sha256);
    } finally {
      delete process.env.AUDIT_REDACT_INPUTS;
    }
  }, 60_000);

  it("in a session draws larger too, and the page does not notice", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const session = { context, page: await context.newPage() };
      const _open: SeeOptions["_open"] = (cfg) => openPageInSession(session, cfg, session.page.url() !== "about:blank");
      const alone = await look({ selector: ".price" });
      const r = await look({ selector: ".price" }, { _open });
      expect(r.zoom).toEqual(alone.zoom);
      expect(r.screenshot!.sha256).toBe(alone.screenshot!.sha256);

      await session.page.evaluate(() => {
        const w = window as unknown as { noticed: string[] };
        w.noticed = [];
        for (const e of ["resize", "scroll", "blur"]) addEventListener(e, () => w.noticed.push(e));
      });
      expect((await look({ selector: ".price" }, { _open })).status).toBe("ok");
      expect(await session.page.evaluate(() => [(window as unknown as { noticed: string[] }).noticed, devicePixelRatio])).toEqual([[], 1]);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
