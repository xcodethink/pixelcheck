/**
 * The DOM summary reports what the page shows, and says so when it cannot.
 *
 * - A page whose content cannot be read gives `see`, `act` and `extract` a
 *   `dom` of null, as a read that times out does, instead of a summary with
 *   no headings and no controls.
 * - Text hidden by the element's own overflow, by opacity multiplied down
 *   its ancestors, by position:fixed outside the window, or by sitting
 *   directly in a closed <details> is not visible text.
 * - A line that appears more than once says how many times.
 * - A control inside a disabled <fieldset> or with aria-disabled="true" is
 *   disabled; one inside an inert subtree is not counted as usable;
 *   readonly and required are marked.
 * - A heading or control with no text is named by its images, aria-label or
 *   title; canvases and ::before/::after text are named as not read.
 *
 * These checks run inside `page.evaluate`, so only a real browser says
 * whether they work.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser } from "playwright";
import { tsImport } from "tsx/esm/api";

import { extractDomSummary, readDomSummary } from "../../src/agent/dom-summary.js";
import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { extract, type StagehandOpenFn } from "../../src/core/primitives/extract.js";

type DomSummaryModule = typeof import("../../src/agent/dom-summary.js");

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

async function summarise(html: string, maxText = 5000) {
  const page = await browser.newPage();
  try {
    await page.setContent(html);
    return await extractDomSummary(page, 50, maxText);
  } finally {
    await page.close();
  }
}

function textLines(text: string): string[] {
  return text.split("\n");
}

function lineFor(lines: string[], id: string): string | undefined {
  return lines.find((l) => l.includes(`#${id} `) || l.includes(`#${id}>`));
}

// ── The page cannot be read ─────────────────────────────────────────

describe("a page whose content cannot be read", () => {
  // The page breaks the call the summary starts with, so collecting it
  // throws in the page, as it does when the page navigates away meanwhile.
  const UNREADABLE = `<!doctype html><html><head><title>Orders</title>
    <script>document.createTreeWalker = () => { throw new Error("not today"); };</script>
    </head><body><h1>Orders</h1><button>Refresh</button></body></html>`;

  let server: http.Server;
  let url: string;
  let workspace: string;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(UNREADABLE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), "dom-summary-shown-"));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it("readDomSummary throws; extractDomSummary still says so in its text", async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(UNREADABLE);
      await expect(readDomSummary(page)).rejects.toThrow();
      const summary = await extractDomSummary(page);
      expect(summary.outline).toContain("(unable to read DOM)");
    } finally {
      await page.close();
    }
  });

  it("see returns dom: null instead of an empty summary", async () => {
    const r = await see({ url, artifactsRoot: workspace, waitFor: "load", timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    expect(r.screenshot).not.toBeNull();
    expect(r.dom).toBeNull();
  }, 30_000);

  it("act returns dom: null instead of an empty summary", async () => {
    const r = await act({
      url,
      steps: [{ type: "wait", ms: 10 }],
      artifactsRoot: workspace,
      waitFor: "load",
      timeoutMs: 15_000,
    });
    expect(r.status).toBe("ok");
    expect(r.dom).toBeNull();
  }, 30_000);

  it("extract returns dom: null instead of an empty summary", async () => {
    const open: StagehandOpenFn = async (cfg) => {
      const b = await chromium.launch();
      const context = await b.newContext({ viewport: cfg.viewport });
      const page = await context.newPage();
      await page.goto(cfg.url, { waitUntil: "load", timeout: cfg.timeoutMs });
      return {
        page,
        context,
        consoleErrors: [],
        extract: async () => ({ heading: "Orders" }),
        readMetrics: async () => ({ extractPromptTokens: 0, extractCompletionTokens: 0 }),
        close: async () => {
          await b.close().catch(() => undefined);
        },
      };
    };
    const r = await extract({
      url,
      schema: { type: "object", properties: { heading: { type: "string" } }, required: ["heading"] },
      artifactsRoot: workspace,
      waitFor: "load",
      timeoutMs: 15_000,
      _openStagehand: open,
    });
    expect(r.status).toBe("ok");
    expect(r.data).toEqual({ heading: "Orders" });
    expect(r.dom).toBeNull();
  }, 30_000);
});

// ── Hidden text ─────────────────────────────────────────────────────

describe("text hidden in more ways", () => {
  const PAGE = `
    <p>Review your order before paying.</p>

    <div style="height:0;overflow:hidden">Text directly in a collapsed panel</div>
    <div style="width:0;overflow:hidden">Text directly in a zero-width panel</div>
    <div style="height:0;overflow:auto">Text directly in a collapsed scroll box</div>
    <div style="height:0;padding:8px;overflow:hidden">Text in a padded panel</div>
    <div style="height:40px;overflow:hidden">Text in a short clipped panel</div>

    <p style="opacity:0.01">Text at opacity one hundredth</p>
    <div style="opacity:0.2"><div style="opacity:0.2"><p>Text at a combined opacity of 0.04</p></div></div>
    <div style="opacity:0.3"><p style="opacity:0.3">Text at a combined opacity of 0.09</p></div>
    <p style="opacity:0.5">Text at half opacity</p>

    <p style="position:fixed;top:110vh;left:0">Text fixed below the window</p>
    <p style="position:fixed;top:0;left:110vw">Text fixed right of the window</p>
    <p style="position:fixed;bottom:0;left:0;margin:0">Text in a fixed footer bar</p>
    <div style="position:fixed;top:0;right:0;width:200px;height:60px;overflow:auto">
      <div style="height:2000px"></div>
      <p>Text further down a fixed scroll panel</p>
    </div>
    <div style="transform:translateX(0)">
      <p style="position:fixed;top:2000px;left:0">Text fixed inside a transformed box</p>
    </div>
    <div style="content-visibility:auto">
      <p style="position:fixed;top:2000px;left:0">Text fixed inside a content-visibility box</p>
    </div>
    <div style="transform-style:preserve-3d">
      <p style="position:fixed;top:2000px;left:0">Text fixed inside a preserve-3d box</p>
    </div>
    <div style="will-change:opacity, transform">
      <p style="position:fixed;top:2000px;left:0">Text fixed inside a box about to be transformed</p>
    </div>
    <div style="offset-position:10px 10px">
      <p style="position:fixed;top:2000px;left:0">Text fixed inside a box with an offset position</p>
    </div>
    <div style="will-change:offset-position">
      <p style="position:fixed;top:2000px;left:0">Text fixed inside a box about to get an offset position</p>
    </div>
    <div style="will-change:opacity">
      <p style="position:fixed;top:110vh;left:0">Pinned below the window under will-change opacity</p>
    </div>
    <div style="contain:style">
      <p style="position:fixed;top:110vh;left:0">Pinned below the window under style containment</p>
    </div>
    <div style="contain:size;height:20px">
      <p style="position:fixed;top:110vh;left:0">Pinned below the window under size containment</p>
    </div>
    <div style="container-type:inline-size">
      <p style="position:fixed;top:110vh;left:0">Pinned below the window in a size container</p>
    </div>

    <details><summary>Shipping options</summary>Bare text inside a closed details<p>Wrapped text inside a closed details</p></details>
    <details open><summary>Return policy</summary>Bare text inside an open details</details>

    <div style="height:3000px"></div>
  `;

  const HIDDEN = [
    "Text directly in a collapsed panel",
    "Text directly in a zero-width panel",
    "Text directly in a collapsed scroll box",
    "Text at opacity one hundredth",
    "Text at a combined opacity of 0.04",
    "Text fixed below the window",
    "Text fixed right of the window",
    "Pinned below the window under will-change opacity",
    "Pinned below the window under style containment",
    "Pinned below the window under size containment",
    "Pinned below the window in a size container",
    "Bare text inside a closed details",
    "Wrapped text inside a closed details",
  ];

  const SHOWN = [
    "Review your order before paying.",
    "Text in a padded panel",
    "Text in a short clipped panel",
    "Text at a combined opacity of 0.09",
    "Text at half opacity",
    "Text in a fixed footer bar",
    "Text further down a fixed scroll panel",
    "Text fixed inside a transformed box",
    "Text fixed inside a content-visibility box",
    "Text fixed inside a preserve-3d box",
    "Text fixed inside a box about to be transformed",
    "Text fixed inside a box with an offset position",
    "Text fixed inside a box about to get an offset position",
    "Shipping options",
    "Return policy",
    "Bare text inside an open details",
  ];

  it("leaves hidden text out of [Visible Text]", async () => {
    const s = await summarise(PAGE);
    for (const text of HIDDEN) expect(s.textContent, `"${text}" was reported as visible`).not.toContain(text);
  });

  it("keeps text that can be seen", async () => {
    const s = await summarise(PAGE);
    for (const text of SHOWN) expect(s.textContent, `"${text}" is missing`).toContain(text);
  });
});

// ── Repeated lines ──────────────────────────────────────────────────

describe("a line that appears more than once", () => {
  it("is listed once with how many times it appears", async () => {
    const s = await summarise(`
      <p>Error: invalid</p>
      <p>Error: invalid</p>
      <p>Error: invalid</p>
      <table>
        <tr><td>Widget</td><td>$5</td></tr>
        <tr><td>Widget</td><td>$5</td></tr>
        <tr><td>Gadget</td><td>$7</td></tr>
      </table>
    `);
    expect(textLines(s.textContent)).toEqual(["Error: invalid (×3)", "Widget | $5 (×2)", "Gadget | $7"]);
  });

  it("keeps the count when the text is cut, and counts it in the shown length", async () => {
    const repeated = "A repeated notice that is long enough to be cut by the limit";
    // Six lines of 36 characters leave room for part of the repeated one.
    const others = Array.from({ length: 6 }, (_, i) => `<p>Other paragraph number ${i + 1} with words.</p>`).join("");
    const s = await summarise(`${others}<p>${repeated}</p><p>${repeated}</p>`, 260);
    const lines = textLines(s.textContent);
    const note = lines[lines.length - 1]!;
    const m = /^\(truncated: showing ([\d,]+) of ([\d,]+) characters\)$/.exec(note);
    expect(m, note).not.toBeNull();
    expect(lines.slice(0, -1).join("\n").length).toBe(Number(m![1]!.replace(/,/g, "")));
    const cut = lines.find((l) => l.startsWith("A repeated notice"));
    expect(cut).toBeDefined();
    expect(cut!.endsWith("… (×2)")).toBe(true);
  });
});

// ── Control states ──────────────────────────────────────────────────

describe("control states", () => {
  const PAGE = `
    <fieldset disabled>
      <legend>Shipping <input id="in_legend" value="legend"></legend>
      <input id="fs_in" value="infieldset">
      <button id="fs_btn" type="button">Fieldset button</button>
    </fieldset>
    <div inert>
      <button id="inert_btn" type="button">Inert button</button>
      <a id="inert_link" href="/later">Inert link</a>
    </div>
    <button id="aria_off" type="button" aria-disabled="true">Aria disabled</button>
    <input id="ro" readonly value="fixed">
    <textarea id="ta_ro" readonly>notes</textarea>
    <input id="req" required>
    <select id="sel_req" required><option value="a">A</option></select>
    <input id="cb_ro" type="checkbox" readonly>
    <input id="aria_ro" aria-readonly="true" aria-required="true">
    <button id="plain" type="button">Plain</button>
  `;

  async function controlLines(): Promise<{ lines: string[]; total: number }> {
    const s = await summarise(PAGE);
    return { lines: s.outline.split("\n"), total: s.totalInteractive };
  }

  it("marks a control inside a disabled fieldset as disabled, except in its first legend", async () => {
    const { lines } = await controlLines();
    expect(lineFor(lines, "fs_in")).toBe('<input#fs_in type="text" [disabled]> value="infieldset"');
    expect(lineFor(lines, "fs_btn")).toBe('<button#fs_btn type="button" [disabled]> "Fieldset button"');
    expect(lineFor(lines, "in_legend")).toBe('<input#in_legend type="text"> value="legend"');
  });

  it("marks aria-disabled=true as disabled", async () => {
    const { lines } = await controlLines();
    expect(lineFor(lines, "aria_off")).toBe('<button#aria_off type="button" [disabled]> "Aria disabled"');
    expect(lineFor(lines, "plain")).toBe('<button#plain type="button"> "Plain"');
  });

  it("does not count controls in an inert subtree as usable", async () => {
    const { lines, total } = await controlLines();
    expect(lineFor(lines, "inert_btn")).toBeUndefined();
    expect(lineFor(lines, "inert_link")).toBeUndefined();
    expect(total).toBe(11);
  });

  it("marks readonly and required", async () => {
    const { lines } = await controlLines();
    expect(lineFor(lines, "ro")).toBe('<input#ro type="text" [readonly]> value="fixed"');
    expect(lineFor(lines, "ta_ro")).toBe('<textarea#ta_ro type="textarea" [readonly]> "notes" value="notes"');
    expect(lineFor(lines, "req")).toBe('<input#req type="text" [required]>');
    expect(lineFor(lines, "sel_req")).toBe('<select#sel_req type="select-one" [required]> "A" value="a" options: 1');
    // readonly does not apply to a checkbox.
    expect(lineFor(lines, "cb_ro")).toBe('<input#cb_ro type="checkbox" [unchecked]>');
    expect(lineFor(lines, "aria_ro")).toBe('<input#aria_ro type="text" [readonly] [required]>');
  });
});

// ── Names from images, and what is not read ─────────────────────────

describe("headings and controls with no text", () => {
  const PAGE = `
    <h1><img alt="Acme Store" width="120" height="40"></h1>
    <h2>Featured</h2>
    <h2 aria-label="Account"><svg width="20" height="20"></svg></h2>
    <h3 title="Help"><svg width="20" height="20"></svg></h3>
    <h2><img alt="Dark logo" width="20" height="20" style="display:none"><img alt="Light logo" width="20" height="20"></h2>
    <h2 style="opacity:0"><img alt="Faded heading logo" width="20" height="20"></h2>
    <h4><svg width="20" height="20"></svg></h4>
    <button id="iconbtn" type="button"><img alt="Close" width="16" height="16"></button>
    <a id="cart" href="#cart" title="Cart"><svg width="16" height="16"></svg></a>
    <button id="labelled" type="button" aria-label="Search"><img alt="Magnifier" width="16" height="16"></button>
    <input id="go" type="image" alt="Go" width="20" height="20">
  `;

  it("lists a heading by the alt text of its image, its aria-label or its title, in page order", async () => {
    const s = await summarise(PAGE);
    expect(s.headings).toEqual(["h1: Acme Store", "h2: Featured", "h2: Account", "h3: Help", "h2: Light logo"]);
  });

  it("names a control with no text by its image or title", async () => {
    const lines = (await summarise(PAGE)).outline.split("\n");
    expect(lineFor(lines, "iconbtn")).toBe('<button#iconbtn type="button"> "Close"');
    expect(lineFor(lines, "cart")).toBe('<a#cart href="#cart"> "Cart"');
    // Its aria-label is shown already.
    expect(lineFor(lines, "labelled")).toBe('<button#labelled type="button" aria-label="Search">');
    expect(lineFor(lines, "go")).toBe('<input#go type="image"> "Go"');
  });
});

describe("a control that is a closed details, and a control's title", () => {
  const PAGE = `
    <details id="faq" tabindex="0"><summary>Delivery times</summary>Two to five days.</details>
    <input id="save" type="submit" value="Save" title="Save changes">
    <input id="send" type="submit" title="Send the form">
    <input id="find" placeholder="Search" title="Search the docs">
    <input id="coupon" title="Coupon code">
    <input id="volume" type="range" title="Volume">
    <input id="when" type="date" placeholder="Pick a day" title="Delivery date">
    <input id="agree" type="checkbox" placeholder="Tick" title="Agree to the terms">
  `;

  it("lists a closed details that is itself a control", async () => {
    const lines = (await summarise(PAGE)).outline.split("\n");
    // Named by its summary: what is folded away is not shown.
    expect(lineFor(lines, "faq")).toBe('<details#faq> "Delivery times"');
  });

  it("does not show a title as the text of a field or input button that shows its own", async () => {
    const lines = (await summarise(PAGE)).outline.split("\n");
    expect(lineFor(lines, "save")).toBe('<input#save> value="Save"');
    expect(lineFor(lines, "send")).toBe("<input#send>");
    expect(lineFor(lines, "find")).toBe('<input#find type="text" placeholder="Search">');
    // Nothing they show names these two.
    expect(lineFor(lines, "coupon")).toBe('<input#coupon type="text"> "Coupon code"');
    expect(lineFor(lines, "volume")).toBe('<input#volume type="range"> "Volume" value="50"');
    // These inputs do not show a placeholder, so it does not name them.
    expect(lineFor(lines, "when")).toContain('"Delivery date"');
    expect(lineFor(lines, "agree")).toContain('"Agree to the terms"');
  });
});

describe("what the summary does not read", () => {
  it("says canvases and ::before/::after text are not read", async () => {
    const s = await summarise(`
      <style>
        .badge::after { content: "New"; }
        .icon::before { content: "\\f101"; }
        .req::after { content: " *"; }
        .br::before { content: "\\A"; white-space: pre; }
        .gone::before { content: "Gone"; }
      </style>
      <h1>Sales</h1>
      <canvas width="200" height="100"></canvas>
      <canvas width="200" height="100" style="display:none"></canvas>
      <p>Latest release <span class="badge"></span></p>
      <span class="icon"></span>
      <label class="req">Name</label>
      <span class="br">Line</span>
      <span class="gone" style="display:none"></span>
    `);
    expect(s.outline).toContain(
      "[Not Read]\nWhat is drawn on 1 canvas is not in this summary.\n" +
        "The ::before/::after text of 1 element is not in this summary.",
    );
    expect(s.outline).toContain("[Interactive Elements] (none)");
  });
});

// ── Loaded through tsx ──────────────────────────────────────────────

it("reads the page when loaded through tsx", async () => {
  // tsx wraps a named function in __name(...), which does not exist in the
  // page; the helpers added here must not be named functions.
  const mod = (await tsImport("../../src/agent/dom-summary.ts", import.meta.url)) as DomSummaryModule;
  const page = await browser.newPage();
  try {
    await page.setContent(`
      <style>.badge::after { content: "New"; }</style>
      <h1><img alt="Acme Store" width="120" height="40"></h1>
      <p>Error: invalid</p><p>Error: invalid</p>
      <p style="position:fixed;top:110vh">Fixed below the window</p>
      <div style="transform:scale(1)"><p style="position:fixed;top:0">Fixed in a transformed box</p></div>
      <div style="opacity:0.2"><p style="opacity:0.2">Faded text</p></div>
      <details><summary>More</summary>Closed text</details>
      <fieldset disabled><button id="fs_btn" type="button">Send</button></fieldset>
      <button id="iconbtn" type="button"><img alt="Close" width="16" height="16"></button>
      <input id="req" required>
      <span class="badge"></span>
      <canvas width="100" height="50"></canvas>
    `);
    const s = await mod.readDomSummary(page, 50, 5000);
    expect(s.headings).toEqual(["h1: Acme Store"]);
    expect(s.textContent).toContain("Error: invalid (×2)");
    expect(s.textContent).toContain("Fixed in a transformed box");
    expect(s.textContent).not.toContain("Fixed below the window");
    expect(s.textContent).not.toContain("Faded text");
    expect(s.textContent).not.toContain("Closed text");
    expect(s.outline).toContain('<button#fs_btn type="button" [disabled]> "Send"');
    expect(s.outline).toContain('<button#iconbtn type="button"> "Close"');
    expect(s.outline).toContain('<input#req type="text" [required]>');
    expect(s.outline).toContain("What is drawn on 1 canvas is not in this summary.");
    expect(s.outline).toContain("The ::before/::after text of 1 element is not in this summary.");
  } finally {
    await page.close();
  }
});
