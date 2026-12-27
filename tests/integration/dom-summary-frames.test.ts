/**
 * What the DOM summary reads inside frames and open shadow roots: the same
 * as in the page itself, where the page shows it, within the summary's
 * limits, and with the same rules for what is hidden and what is secret.
 *
 * The collection runs inside `page.evaluate`, so only a real browser can
 * show whether it works.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readDomSummary, readPageText, type DomSummary } from "../../src/agent/dom-summary.js";
import { see } from "../../src/core/primitives/see.js";

let browser: Browser;
let server: http.Server;
let origin: string;
let other: string;
let pages: Record<string, string> = {};

beforeAll(async () => {
  browser = await chromium.launch();
  server = http.createServer((req, res) => {
    const body = pages[req.url ?? ""];
    if (body === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>${body}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  other = `http://localhost:${port}`;
});

afterAll(async () => {
  await browser?.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

async function onPage<T>(html: Record<string, string>, read: (page: import("playwright").Page) => Promise<T>): Promise<T> {
  pages = html;
  const page = await browser.newPage();
  try {
    await page.goto(`${origin}/`);
    return await read(page);
  } finally {
    await page.close();
  }
}
const summaryOf = (html: Record<string, string>, elements = 50, text = 5_000): Promise<DomSummary> => onPage(html, (page) => readDomSummary(page, elements, text));

/** A page with these shadow roots, by the tag of their host. */
const withShadows = (html: string, roots: Record<string, string>): string => `${html}<script>
  for (const [tag, inner] of Object.entries(${JSON.stringify(roots)})) for (const host of document.querySelectorAll(tag)) host.attachShadow({ mode: "open" }).innerHTML = inner;</script>`;
const FRAME = 'style="width:300px;height:150px"';

describe("open shadow roots", () => {
  it("are read where the page shows them, an element's own children at their slot", async () => {
    const s = await summaryOf({
      "/": withShadows(
        `<h1>Shop <x-badge></x-badge></h1><x-card><span slot=price>5 €</span><b>Tea</b><i slot=nowhere>Never shown</i></x-card>
         <table><tr><td>Total</td><td><x-money></x-money></td></tr></table><p>After</p>`,
        {
          "x-badge": "<style>b { color: red }</style><b>New</b>",
          "x-card": "<h2>Offer</h2><p>Buy <slot></slot> for <slot name=price></slot> today</p><p><slot name=note>No note yet</slot></p><button>Add</button>",
          "x-money": "<div><span>12</span>,00</div>",
        },
      ),
    });
    expect(s.headings).toEqual(["h1: Shop New", "h2: Offer"]);
    expect(s.textContent.split("\n")).toEqual(["Buy Tea for 5 € today", "No note yet", "Total | 12,00", "After"]);
    expect(s.outline).toContain('[Interactive Elements] (1)\n<button> "Add"');
    expect(s.outline).not.toContain("[Not Read]");
    expect(s.elements).not.toMatch(/Never shown|color: red/);
  });

  it("list their controls in the order of the page, named by what they show", async () => {
    const s = await summaryOf({
      "/": withShadows(`<a href="/one">One</a><x-button>Buy <x-price></x-price></x-button><x-icon></x-icon><x-field></x-field><a href="/two">Two</a>`, {
        "x-button": "<button><slot></slot></button>",
        "x-price": "<style>i { top: 0 }</style><i>now</i>",
        "x-icon": '<button><x-svg></x-svg></button>',
        "x-field": '<label>Password <input name="password" value="hunter2-value"></label><label>Town <input name="town" value="Riga"></label>',
      }),
    });
    expect(s.outline.split("\n").slice(1).map((l) => l.replace(/ href="[^"]*"/, ""))).toEqual([
      '<a> "One"',
      '<button> "Buy now"',
      "<button>",
      '<input type="text" label="Password"> value="[redacted]"',
      '<input type="text" label="Town"> value="Riga"',
      '<a> "Two"',
    ]);
    expect(s.elements).not.toContain("hunter2-value");
  });

  it("hide what cannot be seen there, by themselves or by what their host is in", async () => {
    const s = await summaryOf({
      "/": withShadows(
        `<div style="opacity:0"><x-a></x-a></div><div style="height:0;overflow:hidden"><x-b></x-b></div><x-c></x-c><div inert><x-d></x-d></div>
         <x-e style="display:contents"></x-e><div style="background:#fff"><x-f>Slotted white</x-f></div>`,
        {
          "x-a": "Ghost one <button>Ghost button</button>",
          "x-b": "<p>Ghost two</p>",
          "x-c": "<p style='display:none'>Ghost three</p><p style='font-size:1px'>Ghost four</p><p>Seen</p>",
          "x-d": "<button>Not to be used</button>",
          "x-e": "Straight in the root <button>Go</button>",
          "x-f": "<div style='color:#fefefe'><slot></slot></div>",
        },
      ),
    });
    // A transparent button still works, so it is listed. An inert one is only seen.
    expect(s.outline).toContain('(2)\n<button> "Ghost button"\n<button> "Go"');
    expect(s.textContent.split("\n")).toEqual(["Seen", "Not to be used", "Straight in the root Go"]);
  });
});

describe("frames", () => {
  it("have a section of their own, named by their site when it is another, those in them too", async () => {
    const s = await summaryOf({
      "/": `<h1>Checkout</h1><p>Pay here</p><iframe src="${other}/pay" ${FRAME}></iframe><iframe src="/terms" ${FRAME}></iframe><iframe srcdoc="<p>Written in place</p>" ${FRAME}></iframe><button>Back</button>`,
      "/pay": `<h2>Card</h2><p>Secured</p><input name="cardnumber" value="4111-value"><button>Confirm</button><iframe src="${origin}/inner" ${FRAME}></iframe>`,
      "/terms": `<p>Our terms</p>`,
      "/inner": `<p>Deep inside</p><a href="/x">Help</a>`,
    });
    const site = `[Frame ${new URL(other).host}]`;
    expect(s.outline).toBe(
      `[Headings]\nh1: Checkout\n\n[Interactive Elements] (1)\n<button> "Back"\n\n${site}\nh2: Card\n<input type="text"> value="[redacted]"\n<button> "Confirm"\n\n[Frame]\n<a href="${origin}/x"> "Help"`,
    );
    expect(s.textContent).toBe(`Pay here\n${site}\nSecured\n[Frame]\nDeep inside\n[Frame]\nOur terms\n[Frame]\nWritten in place`);
    expect(s).toMatchObject({ headings: ["h1: Checkout"], totalInteractive: 4, frames: [other] });
    expect(s.elements).not.toContain("4111-value");
  });

  it("are not read when they are hidden, or empty, and those of no site are the page's own", async () => {
    const s = await summaryOf({
      "/": `<p>Hello</p><iframe src="/ghost" style="display:none"></iframe><iframe src="/ghost" style="position:absolute;left:-9999px"></iframe>
        <div style="opacity:0"><iframe src="/ghost" ${FRAME}></iframe></div><iframe ${FRAME}></iframe>`,
      "/ghost": "<p>Ghost</p>",
    });
    expect(s.elements).toBe("[Interactive Elements] (none)\n\n[Visible Text]\nHello");
    expect(s).not.toHaveProperty("frames");
  });

  it("are read in shadow roots too, and only inside the part of the page that is asked for", async () => {
    const html = {
      "/": withShadows(`<main id=part><p>Inside</p><x-pay></x-pay></main><iframe src="/b" ${FRAME}></iframe>`, { "x-pay": `<iframe src="/a" ${FRAME}></iframe>` }),
      "/a": "<p>Frame A</p>",
      "/b": "<p>Frame B</p>",
    };
    expect((await summaryOf(html)).textContent).toBe("Inside\n[Frame]\nFrame A\n[Frame]\nFrame B");
    expect(await onPage(html, (page) => readPageText(page, "#part"))).toBe("Inside\n[Frame]\nFrame A\n\n[Interactive Elements] (none)");
  });

  it("get a share of the limits when the page has used them up", async () => {
    const line = (n: number): string => `<p>Line ${n} of a page with much to say</p>`;
    const many = (what: string, n: number): string => Array.from({ length: n }, (_, i) => `<button>${what} ${i}</button>`).join("");
    const s = await summaryOf(
      { "/": `${Array.from({ length: 50 }, (_, i) => line(i)).join("")}${many("Page", 30)}<iframe src="/a" ${FRAME}></iframe>`, "/a": `${Array.from({ length: 50 }, (_, i) => line(i)).join("")}${many("Frame", 30)}` },
      20,
      500,
    );
    expect(s.outline).toContain("[Interactive Elements] (showing first 20 of 30)");
    expect(s.outline.split("[Frame]\n")[1]!.split("\n")).toEqual([...Array.from({ length: 10 }, (_, i) => `<button> "Frame ${i}"`), "(+20 more controls)"]);
    const [page, frame] = s.textContent.split("\n[Frame]\n") as [string, string];
    expect(page.length).toBeLessThan(600);
    expect(frame).toMatch(/^Line 0 [^]*\(truncated: showing (1[5-9]\d|200) of [\d,]+ characters\)$/);
    expect(s.totalInteractive).toBe(60);
  });

  it("that do not answer or break are counted as not read, and do not hold up the page", async () => {
    const html = {
      "/": `<p>Hello</p>${["busy", "broken", "a"].map((at) => `<iframe src="/${at}" ${FRAME}></iframe>`).join("")}`,
      "/busy": "<p>Busy</p>",
      "/broken": "<p>Broken</p><script>window.matchMedia = () => { throw new Error('not today'); };</script>",
      "/a": "<p>Quick</p>",
    };
    await onPage(html, async (page) => {
      // Frames of one site share a process here, so a real busy one would stop them all.
      const busy = page.frames().find((f) => f.url().endsWith("/busy"))!;
      busy.evaluate = () => new Promise<never>(() => undefined);
      const began = Date.now();
      const s = await readDomSummary(page);
      expect(Date.now() - began).toBeLessThan(4_000);
      expect(s.textContent).toBe("Hello\n[Frame]\nQuick");
      expect(s.outline).toContain("inside 2 frames are not in this summary");
    });
  }, 30_000);

  it("past the first ten are counted", async () => {
    const s = await summaryOf({ "/": `<iframe src="/a" ${FRAME}></iframe>`.repeat(13), "/a": "<p>Same</p>" });
    expect(s.textContent.match(/\[Frame\]/g)).toHaveLength(10);
    expect(s.outline).toContain("inside 3 frames are not in this summary");
  });

  it("share one limit, the first frame before the next", async () => {
    const buttons = (name: string, n: number): string => Array.from({ length: n }, (_, i) => `<button>${name} ${i}</button>`).join("");
    const words = (name: string): string => `<p>${`${name} words `.repeat(12)}</p>`;
    const s = await summaryOf(
      {
        "/": `${buttons("Page", 20)}<iframe src="/one" ${FRAME}></iframe><iframe src="/two" ${FRAME}></iframe>`,
        "/one": `${words("first")}${buttons("One", 8)}`,
        "/two": `${words("second")}${buttons("Two", 8)}`,
      },
      20,
      200,
    );
    const listed = (name: string): number => s.outline.split(`<button> "${name} `).length - 1;
    expect([listed("Page"), listed("One"), listed("Two")]).toEqual([20, 8, 2]);
    expect(s.outline).toContain("(+6 more controls)");
    expect(s.textContent.match(/first words/g)).toHaveLength(12);
    expect(s.textContent.match(/second words/g)?.length ?? 0).toBeLessThan(6);
  });

  it("without an address of their own are of the site of the frame they are in", async () => {
    const s = await summaryOf({
      "/": `<h1>Page</h1><iframe src="${other}/pay" ${FRAME}></iframe>`,
      "/pay": `<iframe srcdoc="<p>Written by the other site</p>" ${FRAME}></iframe>`,
    });
    expect(s.textContent).toBe(`[Frame ${new URL(other).host}]\nWritten by the other site`);
    expect(s.frames).toEqual([other]);
  });

  it("are read ten at most, those inside others counted too", async () => {
    const s = await summaryOf({
      "/": `<h1>Page</h1>${`<iframe src="/outer" ${FRAME}></iframe>`.repeat(6)}`,
      "/outer": `<p>Outer</p><iframe src="/inner" ${FRAME}></iframe>`,
      "/inner": "<p>Inner</p>",
    });
    expect(s.textContent.match(/^\[Frame\]$/gm)).toHaveLength(10);
    // The sixth outer one. What is in it is not known.
    expect(s.outline).toContain("inside 1 frame are not in this summary");
  });
});

describe("the result of see", () => {
  it("names the other sites its summary has text of", async () => {
    pages = { "/": `<p>Hello</p><iframe src="${other}/pay" ${FRAME}></iframe>`, "/pay": "<button>Confirm</button>" };
    const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "summary-frames-"));
    try {
      const { dom } = await see({ url: `${origin}/`, artifactsRoot });
      expect(dom).toMatchObject({ interactive_count: 1, headings: [], frames: [other], text_excerpt: "Hello" });
      expect(dom!.summary).toContain(`[Interactive Elements] (none outside the frames below)\n\n[Frame ${new URL(other).host}]\n<button> "Confirm"`);
    } finally {
      fs.rmSync(artifactsRoot, { recursive: true, force: true });
    }
  }, 30_000);
});
