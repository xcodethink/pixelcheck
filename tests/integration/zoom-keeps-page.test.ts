/**
 * A close-up leaves the page as it was: its window, its screen, what its
 * media queries say and where it is scrolled to. Of an area in view the page
 * does not notice anything. In real browsers.
 *
 * What a close-up shows is in tests/integration/see-zoom.test.ts.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser, type BrowserContext, type BrowserContextOptions, type Frame, type Page } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { OTHER_BROWSERS } from "../../src/core/browser/browser-name.js";
import { openPageInSession } from "../../src/core/browser/open-page.js";
import { launchOther } from "../../src/core/browser/other-browsers.js";
import { CallCancelledError, runInCallScope } from "../../src/core/call-scope.js";
import { policyFromEnv } from "../../src/core/net-guard/policy.js";
import { connectionTo } from "../../src/core/page-connection.js";
import { resizePage } from "../../src/core/page-screen.js";
import { see, type SeeOptions } from "../../src/core/primitives/see.js";
import { HANDOFF_TIMES } from "../../src/core/session/handoff.js";
import { fullBrowserInstalled, launchSessionBrowser } from "../../src/core/session/launch.js";
import { SessionRecords } from "../../src/core/session/records.js";
import { BrowserSessionRegistry } from "../../src/core/session/registry.js";
import { captureZoom } from "../../src/core/zoom.js";

interface Watched extends Window {
  /** How the page is now. */
  now: () => Record<string, unknown>;
  /** How it was when it loaded. */
  first: Record<string, unknown>;
  /** What has happened to it since. */
  noticed: string[];
}

const FOR_PHONES = '<meta name="viewport" content="width=device-width">';
const HTML = `<!doctype html>${FOR_PHONES}<title>Watched</title><style>
  body { margin: 0; height: 9000px } body > * { position: absolute; left: 10px; width: 200px; height: 100px }
  .near { top: 120px; background: #f00 } .far { top: 5000px; background: #00f }
  .box { top: 240px; overflow: auto } .box i { display: block; height: 700px } .inner { height: 40px; background: #fa0 }
  iframe { top: 120px; left: 230px; width: 120px; border: 0 }
  </style><div class="near"></div><div class="far"></div><div class="box"><i></i><div class="inner"></div></div>
  <script>
    const QUERIES = ["(min-resolution: 1.5dppx)", "(orientation: portrait)", "(pointer: coarse)", "(hover: hover)", "(max-width: 700px)", "(min-height: 400px)", "(device-width: 800px)"].map((q) => matchMedia(q));
    const box = document.querySelector(".box");
    window.now = () => ({
      ratio: devicePixelRatio, window: [innerWidth, innerHeight], around: [outerWidth, outerHeight], layout: document.documentElement.clientWidth,
      screen: [screen.width, screen.height, screen.availWidth, screen.availHeight, screen.orientation?.type, screen.orientation?.angle],
      touch: navigator.maxTouchPoints, queries: QUERIES.map((q) => q.media + " " + q.matches), scroll: [scrollX, scrollY, box.scrollTop],
    });
    // While a page loads on a busy machine, Chromium can still say that the window around it is 0 x 0.
    window.first = { ...now(), around: undefined };
    window.noticed = [];
    addEventListener("resize", () => noticed.push("resize"));
    addEventListener("scroll", () => noticed.push("scroll"), true);
    addEventListener("blur", () => noticed.push("blur"));
    visualViewport.addEventListener("resize", () => noticed.push("viewport resize"));
    screen.orientation?.addEventListener("change", () => noticed.push("orientation"));
    screen.addEventListener?.("change", () => noticed.push("screen"));
    for (const q of QUERIES) q.addEventListener("change", (e) => noticed.push(q.media + " " + e.matches));
    new ResizeObserver(() => noticed.push("observed")).observe(document.documentElement);
  </script>`;

const WINDOW = { viewport: { width: 1000, height: 600 } };
const PHONE: BrowserContextOptions = { viewport: { width: 390, height: 664 }, screen: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const KINDS: [string, BrowserContextOptions][] = [
  ["a window", WINDOW],
  ["a phone", PHONE],
  ["a phone on its side", { ...PHONE, viewport: { width: 800, height: 360 }, screen: { width: 844, height: 390 }, deviceScaleFactor: 2.625 }],
  ["a window of no set size", { viewport: null }],
  ["a touch screen", { viewport: { width: 700, height: 900 }, deviceScaleFactor: 2, hasTouch: true }],
];

let server: http.Server;
let base: string;
let workspace: string;
let browser: Browser;
const opened: BrowserContext[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    // "localhost" is another site than "127.0.0.1".
    const frame = req.url === "/framed" ? `<iframe src="http://localhost:${(server.address() as AddressInfo).port}/inside"></iframe>` : "";
    res.end((req.url === "/wide" ? HTML.replace(FOR_PHONES, "") : HTML) + frame);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "zoom-keeps-"));
  // A frame of another site gets a process of its own, as it does in the full browser.
  browser = await chromium.launch({ args: ["--site-per-process"] });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(opened.splice(0).map((c) => c.close()));
});

afterAll(async () => {
  await browser.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function contextWith(options: BrowserContextOptions, from: Browser = browser): Promise<BrowserContext> {
  const context = await from.newContext(options);
  opened.push(context);
  return context;
}

/** What the browser tells a page, it tells it before the next frame. */
const told = (page: Page | Frame): Promise<void> =>
  page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 50)))));

/** A page that is not at its top, and has noticed nothing so far. */
async function watched(context: BrowserContext, at = "/a"): Promise<Page> {
  const page = await context.newPage();
  await page.goto(base + at);
  await page.evaluate(() => {
    scrollTo(0, 60);
    document.querySelector(".box")!.scrollTop = 25;
  });
  await told(page);
  for (const frame of page.frames()) await frame.evaluate(() => void ((window as unknown as Watched).noticed.length = 0));
  return page;
}

const now = (page: Page | Frame) => page.evaluate(() => (window as unknown as Watched).now());
const nowAndFirst = async (page: Page) => ({ now: await now(page), first: await page.evaluate(() => (window as unknown as Watched).first) });
async function noticed(page: Page | Frame): Promise<string[]> {
  await told(page);
  return page.evaluate(() => (window as unknown as Watched).noticed);
}

const NEAR = { selector: ".near" };
const FAR = { selector: ".far" };
const BELOW = { region: { x: 10, y: 5000, width: 200, height: 100 } };

/** The size of an image and the colour in its middle. */
async function picture(png: Buffer | string): Promise<string> {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels;
  return `${info.width}x${info.height} ${[...data.subarray(at, at + 3)].join(",")}`;
}

describe.each(KINDS)("a close-up on %s", (_kind, options) => {
  it("of something in view is not noticed by the page", async () => {
    const page = await watched(await contextWith(options));
    const before = await now(page);
    for (const zoom of [NEAR, { region: { x: 10, y: 120, width: 200, height: 100 } }]) {
      for (const scale of [1, 2, 3]) {
        expect(await picture((await captureZoom(page, { ...zoom, scale })).png)).toBe(`${200 * scale}x${100 * scale} 255,0,0`);
        expect(await noticed(page)).toEqual([]);
        expect(await now(page)).toEqual(before);
      }
    }
  });

  it("of something further down scrolls there and back", async () => {
    const page = await watched(await contextWith(options));
    const before = await now(page);
    expect(await picture((await captureZoom(page, FAR)).png)).toBe("400x200 0,0,255");
    expect(new Set(await noticed(page))).toEqual(new Set(["scroll"]));
    expect(await now(page)).toEqual(before);
    // The box in the page is scrolled back too.
    expect(await picture((await captureZoom(page, { selector: ".inner" })).png)).toMatch(/ 255,170,0$/);
    expect(await now(page)).toEqual(before);
  });

  it("of an area out of view leaves the page as it was", async () => {
    const page = await watched(await contextWith(options));
    const before = await now(page);
    expect(await picture((await captureZoom(page, BELOW)).png)).toBe("400x200 0,0,255");
    // Its window has another size meanwhile, which the page is told; the kind of screen it is on stays the same.
    expect((await noticed(page)).filter((n) => /screen|^orientation|resolution|pointer|hover|device/.test(n))).toEqual([]);
    expect(await now(page)).toEqual(before);
  });
});

/** The colours an image has in its first and last rows and columns, which are of something else when it is not just of the element. */
async function edges(png: Buffer): Promise<Set<string>> {
  const { data, info } = await sharp(png).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const found = new Set<string>();
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (y > 0 && y < info.height - 1 && x > 0 && x < info.width - 1) continue;
      const at = (y * info.width + x) * info.channels;
      found.add([...data.subarray(at, at + 3)].join(","));
    }
  }
  return found;
}

describe("a close-up", () => {
  it("of an element that fits the window but for a part of a pixel is not noticed by the page either", async () => {
    const page = await (await contextWith(WINDOW)).newPage();
    // Scrolled to, it ends 0.19 pixels below the window.
    await page.setContent(`<body style="margin:0;height:3000px"><div id="it" style="position:absolute;left:300px;top:372px;width:400px;height:549.1875px;background:#00f"></div>
      <script>window.sizes = []; addEventListener("resize", () => sizes.push([innerWidth, innerHeight]));</script>`);
    const { png, info } = await captureZoom(page, { selector: "#it", scale: 1 });
    await told(page);
    expect(await page.evaluate(() => (window as unknown as { sizes: unknown[] }).sizes)).toEqual([]);
    expect(info).toEqual({ selector: "#it", x: 300, y: 372, width: 400, height: 549, scale: 1 });
    expect(await edges(png)).toEqual(new Set(["0,0,255"]));
  });

  it("of an element larger than the window shows all of it when the page lays itself out anew for the picture", async () => {
    const page = await (await contextWith(WINDOW)).newPage();
    await page.setContent(`<body style="margin:0;height:3000px"><div id="it" style="position:absolute;left:370px;top:200px;width:400px;height:900px;background:#00f"></div>
      <script>addEventListener("resize", () => Object.assign(document.getElementById("it").style, { left: "306px", width: "464px" }));</script>`);
    const { png, info } = await captureZoom(page, { selector: "#it", scale: 1 });
    expect(info).toEqual({ selector: "#it", x: 306, y: 200, width: 464, height: 900, scale: 1 });
    expect(await edges(png)).toEqual(new Set(["0,0,255"]));
  });

  it("scrolls back the boxes in a component around the element, and those around the component", async () => {
    const page = await watched(await contextWith(WINDOW));
    await page.evaluate(() => {
      const outer = document.querySelector(".box")!;
      outer.innerHTML = '<i></i><x-list style="display: block"><div class="slotted" style="height: 40px; background: #a0a"></div></x-list>';
      outer.querySelector("x-list")!.attachShadow({ mode: "open" }).innerHTML =
        '<div class="list" style="overflow: auto; height: 60px"><p style="height: 500px"></p><slot></slot><p style="height: 500px"></p><b class="inside" style="display: block; height: 30px; background: #0aa"></b></div>';
    });
    const places = () =>
      page.evaluate(() => {
        const outer = document.querySelector(".box")!;
        return [scrollY, outer.scrollTop, outer.querySelector("x-list")!.shadowRoot!.querySelector(".list")!.scrollTop];
      });
    const before = await places();
    expect(await picture((await captureZoom(page, { selector: ".slotted" })).png)).toMatch(/ 170,0,170$/);
    expect(await places()).toEqual(before);
    expect(await picture((await captureZoom(page, { selector: ".inside" })).png)).toMatch(/ 0,170,170$/);
    expect(await places()).toEqual(before);
  });

  it("does not take the word of the page's scripts for the screen it is on", async () => {
    const page = await watched(await contextWith(PHONE));
    const before = await now(page);
    const own = await page.evaluateHandle(() => {
      const [ratio, width] = [Object.getOwnPropertyDescriptor(window, "devicePixelRatio")!, Object.getOwnPropertyDescriptor(Screen.prototype, "width")!];
      Object.defineProperty(window, "devicePixelRatio", { ...ratio, get: () => 1 });
      Object.defineProperty(Screen.prototype, "width", { ...width, get: () => "wide" });
      return { ratio, width };
    });
    expect(await picture((await captureZoom(page, NEAR)).png)).toBe("400x200 255,0,0");
    expect(await noticed(page)).toEqual([]);
    await own.evaluate(({ ratio, width }) => {
      Object.defineProperty(window, "devicePixelRatio", ratio);
      Object.defineProperty(Screen.prototype, "width", width);
    });
    expect(await now(page)).toEqual(before);
  });

  it("leaves a page that was not made for phones as wide as a phone shows it", async () => {
    const page = await watched(await contextWith(PHONE), "/wide");
    const before = await now(page);
    expect(before.layout).toBe(980);
    // The browser measures the element with fractions of a pixel then, so a row more can be in the picture.
    expect(await picture((await captureZoom(page, NEAR)).png)).toMatch(/^400x20[02] 255,0,0$/);
    expect(await noticed(page)).toEqual([]);
    expect(await now(page)).toEqual(before);
  });

  it("does not keep a phone from being turned", async () => {
    const [looked, plain] = [await watched(await contextWith(PHONE)), await watched(await contextWith(PHONE))];
    await captureZoom(looked, NEAR);
    for (const size of [{ width: 844, height: 390 }, { width: 600, height: 600 }, { width: 412, height: 915 }]) {
      await resizePage(looked, size);
      await plain.setViewportSize(size);
      await Promise.all([told(looked), told(plain)]);
      expect(await now(looked)).toEqual(await now(plain));
      await Promise.all([looked.reload(), plain.reload()]);
      expect(await now(looked)).toEqual(await now(plain));
    }
  });

  it("leaves the other tabs alone, and the tab it is of", async () => {
    const context = await contextWith(PHONE);
    const [one, two] = [await watched(context), await watched(context, "/b")];
    const before = [await now(one), await now(two)];
    for (const page of [two, one, two]) await captureZoom(page, NEAR);
    expect([await now(one), await now(two)]).toEqual(before);
    expect([await noticed(one), await noticed(two)]).toEqual([[], []]);
  });

  it("leaves a frame of another site alone", async () => {
    const page = await watched(await contextWith(PHONE), "/framed");
    const frame = page.frames()[1]!;
    expect(new URL(frame.url()).hostname).toBe("localhost");
    // It has a process of its own: another one than the page's can be connected to.
    await connectionTo(page, frame);
    const before = [await now(page), await now(frame)];
    expect(await picture((await captureZoom(page, { selector: "iframe" })).png)).toBe("240x200 255,255,255");
    expect(await picture((await captureZoom(page, NEAR)).png)).toBe("400x200 255,0,0");
    expect([await now(page), await now(frame)]).toEqual(before);
    expect([await noticed(page), await noticed(frame)]).toEqual([[], []]);
  });

  it("of an element in a frame scrolls back the frame and the page around it", async () => {
    const page = await (await contextWith(WINDOW)).newPage();
    const inner = `<body style='margin:0;height:4000px'><button style='position:absolute;left:20px;top:2500px;width:120px;height:40px;border:0;background:#00f;color:#00f;font-size:4px'>Pay</button>`;
    await page.setContent(`<body style="margin:0;height:6000px"><iframe style="position:absolute;left:100px;top:3000px;width:400px;height:300px;border:0" srcdoc="${inner}"></iframe>`);
    const frame = page.frames()[1]!;
    await frame.waitForSelector("button");
    await page.evaluate(() => scrollTo(0, 60));
    await frame.evaluate(() => scrollTo(0, 25));
    const places = async () => [await page.evaluate(() => scrollY), await frame.evaluate(() => scrollY)];
    const { png, info } = await captureZoom(page, { find: { role: "button", name: "pay" } });
    expect(await picture(png)).toBe("240x80 0,0,255");
    expect(info).toMatchObject({ x: 120, width: 120, height: 40, scale: 2 });
    expect(info).not.toHaveProperty("selector");
    expect(await places()).toEqual([60, 25]);
  });

  it("that fails leaves the page as it was", async () => {
    const page = await watched(await contextWith(PHONE));
    const before = await now(page);
    const cdp = await connectionTo(page);
    const send = cdp.send.bind(cdp) as (method: string, params?: object) => Promise<unknown>;
    vi.spyOn(cdp, "send").mockImplementation((async (method: string, params?: object) => {
      if (method === "Page.captureScreenshot") throw new Error("Unable to capture screenshot");
      return send(method, params);
    }) as typeof cdp.send);
    for (const zoom of [NEAR, FAR, BELOW]) await expect(captureZoom(page, zoom)).rejects.toThrow("Unable to capture screenshot");
    await told(page);
    expect(await now(page)).toEqual(before);
  });

  it("that is cancelled leaves the page as it was", async () => {
    const page = await watched(await contextWith(PHONE));
    const before = await now(page);
    const cancel = new AbortController();
    const zooming = runInCallScope(cancel.signal, () => captureZoom(page, FAR));
    zooming.catch(() => undefined);
    await page.waitForFunction(() => scrollY > 4_000, undefined, { polling: 10 });
    cancel.abort();
    await expect(zooming).rejects.toThrow(CallCancelledError);
    await told(page);
    expect(await now(page)).toEqual(before);
  });

  it("that ends late does not take a new size back", async () => {
    const page = await watched(await contextWith(WINDOW));
    await captureZoom(page, NEAR);
    const cdp = await connectionTo(page);
    const send = cdp.send.bind(cdp) as (method: string, params?: object) => Promise<unknown>;
    let started!: () => void;
    const capturing = new Promise<void>((resolve) => (started = resolve));
    vi.spyOn(cdp, "send").mockImplementation(((method: string, params?: object) => {
      if (method !== "Page.captureScreenshot") return send(method, params);
      // The page is busy, so it is not drawn before that is over.
      void page.evaluate(() => {
        const until = Date.now() + 1_500;
        while (Date.now() < until);
      });
      const shot = send(method, params);
      started();
      return shot;
    }) as typeof cdp.send);
    const zooming = captureZoom(page, NEAR);
    await capturing;
    await resizePage(page, { width: 500, height: 700 });
    await zooming;
    await told(page);
    const other = await watched(await contextWith({ viewport: { width: 500, height: 700 } }));
    expect(await now(page)).toEqual(await now(other));
  });
});

describe("a session after a close-up", () => {
  it("has a page that noticed nothing of one of an area in view, and is where it was after one of another area", async () => {
    const context = await contextWith(WINDOW);
    const page = await watched(context);
    const before = await now(page);
    const look = async (region: { x: number; y: number; width: number; height: number }) => {
      const result = await see({ url: page.url(), zoom: { region }, artifactsRoot: workspace, _open: (cfg) => openPageInSession({ page, context }, cfg, true) });
      expect(result.error).toBeUndefined();
      return picture(result.screenshot!.path);
    };
    expect(await look({ x: 10, y: 120, width: 200, height: 100 })).toBe("400x200 255,0,0");
    expect(await noticed(page)).toEqual([]);
    expect(await look(BELOW.region)).toBe("400x200 0,0,255");
    expect(await now(page)).toEqual(before);
  });

  it("has the size its calls ask for, on every page it opens", async () => {
    const registry = new BrowserSessionRegistry({
      launch: launchSessionBrowser,
      records: new SessionRecords(path.join(workspace, "run")),
      policy: policyFromEnv,
      profileDir: (p) => path.join(workspace, "profiles", p),
      maxSessions: 3,
      maxOnMachine: 20,
      idleMs: 60_000,
      turnWaitMs: 30_000,
      handoff: HANDOFF_TIMES,
      whyNoWindow: () => undefined,
    });
    /** One call of `see`: of `at`, or of the page that is open. Returns how the page is, and was when it loaded. */
    const look = (more: { at?: string; viewport?: { width: number; height: number }; zoom?: SeeOptions["zoom"] }) =>
      registry.run({ name: "shop", tool: "see", needsPage: !more.at, viewport: more.viewport }, async (lease) => {
        const url = base + (more.at ?? "");
        const result = await see({ url, zoom: more.zoom, artifactsRoot: workspace, waitFor: "load", _open: (cfg) => openPageInSession(lease, cfg, !more.at) });
        expect(result.error).toBeUndefined();
        if (more.zoom) expect(await picture(result.screenshot!.path)).toBe("400x200 255,0,0");
        return nowAndFirst(lease.page);
      });
    /** How a page of that size is that was never looked at closely. */
    const plain = async (width: number, height: number) => {
      const page = await (await contextWith({ viewport: { width, height } })).newPage();
      await page.goto(`${base}/plain`);
      return nowAndFirst(page);
    };
    try {
      const [phone, tablet, desktop] = [await plain(390, 844), await plain(768, 1024), await plain(1280, 800)];
      expect(await look({ at: "/a", viewport: { width: 390, height: 844 } })).toEqual(phone);
      expect(await look({ zoom: NEAR })).toEqual(phone);
      expect(await look({})).toEqual(phone);
      expect(await look({ zoom: NEAR })).toEqual(phone);
      // Another size, for the page that is open and those opened next.
      expect((await look({ zoom: NEAR, viewport: { width: 768, height: 1024 } })).now).toEqual(tablet.now);
      expect(await look({ at: "/b" })).toEqual(tablet);
      expect((await look({ viewport: { width: 1280, height: 800 } })).now).toEqual(desktop.now);
      expect(await look({ at: "/c" })).toEqual(desktop);
      expect(await look({ zoom: NEAR })).toEqual(desktop);
      expect(await look({ at: "/a" })).toEqual(desktop);
    } finally {
      await registry.stop(1_000);
    }
  });
});

describe.skipIf(!fullBrowserInstalled())("a close-up in a window that a person can use", () => {
  it("is of the size asked for on a screen of high resolution, which the page does not get to know of", async () => {
    const dense = await chromium.launch({ channel: "chromium", args: ["--force-device-scale-factor=2"] });
    try {
      const page = await watched(await contextWith(WINDOW, dense));
      const before = await now(page);
      expect(await picture((await captureZoom(page, NEAR)).png)).toBe("400x200 255,0,0");
      expect(await noticed(page)).toEqual([]);
      expect(await now(page)).toEqual(before);
      expect(await picture((await captureZoom(page, BELOW)).png)).toBe("400x200 0,0,255");
      expect(await now(page)).toEqual(before);
    } finally {
      await dense.close();
    }
  });

  it("shows the same part of a page that the person has the browser show larger, and leaves it at that", async () => {
    const profile = path.join(workspace, "larger");
    fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
    const TO_110_PERCENT = Math.log(1.1) / Math.log(1.2);
    fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ partition: { default_zoom_level: { x: TO_110_PERCENT } } }));
    const context = await chromium.launchPersistentContext(profile, { channel: "chromium", ...WINDOW });
    try {
      const page = await watched(context);
      const before = await now(page);
      expect(before.ratio).toBeCloseTo(1.1);
      // The browser measures the element with fractions of a pixel then, so a row more can be in the picture.
      expect(await picture((await captureZoom(page, NEAR)).png)).toMatch(/^400x20[02] 255,0,0$/);
      expect(await noticed(page)).toEqual([]);
      expect(await picture((await captureZoom(page, BELOW)).png)).toBe("400x200 0,0,255");
      expect(await now(page)).toEqual(before);
    } finally {
      await context.close();
    }
  });
});

describe.each(OTHER_BROWSERS)("a close-up in %s", (name) => {
  it("is not noticed by the page, which is scrolled back", async () => {
    const other = await launchOther(name, { headless: true }, (type, options) => type.launch(options));
    try {
      const page = await watched(await contextWith(WINDOW, other));
      const before = await now(page);
      expect(await picture((await captureZoom(page, NEAR)).png)).toBe("200x100 255,0,0");
      expect(await picture((await captureZoom(page, BELOW)).png)).toBe("200x100 0,0,255");
      expect(await noticed(page)).toEqual([]);
      expect(await picture((await captureZoom(page, FAR)).png)).toBe("200x100 0,0,255");
      expect(new Set(await noticed(page))).toEqual(new Set(["scroll"]));
      expect(await now(page)).toEqual(before);
    } finally {
      await other.close();
    }
  });
});
