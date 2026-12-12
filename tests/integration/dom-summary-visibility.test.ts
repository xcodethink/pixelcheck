import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser, type Page } from "playwright";
import { extractDomSummary } from "../../src/agent/dom-summary.js";

/**
 * The DOM summary's [Visible Text] and [Headings] must hold only text a
 * person looking at the page can see.
 *
 * It used to judge visibility by size alone, so a pre-rendered
 * "Payment successful" banner at opacity 0 went to the model as visible
 * text, and the model could report a checkout as passed before it ran.
 * Measured in Chromium: opacity 0, visibility:hidden and a transparent parent
 * all came through.
 *
 * The visibility check runs inside `page.evaluate`, so only a real browser
 * says whether it works (see input-redaction.test.ts for how a unit test
 * missed exactly this before).
 */

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

const SR_ONLY =
  "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0";

const PAGE = `
  <h1>Checkout page</h1>
  <h2 style="opacity:0">Heading at opacity zero</h2>
  <h3 style="${SR_ONLY}">Heading for screen readers</h3>

  <p>Review your order before paying.</p>
  <p style="opacity:0">Text at opacity zero</p>
  <p style="visibility:hidden">Text under visibility hidden</p>
  <div style="opacity:0"><p>Text inside a transparent parent</p></div>
  <div role="alert" style="opacity:0">Payment successful - order confirmed</div>
  <p style="position:absolute;left:-9999px">Text moved off the left edge</p>
  <span style="${SR_ONLY}">Text for screen readers only</span>
  <span style="position:absolute;clip-path:inset(50%)">Text clipped by clip-path</span>
  <div style="height:0;overflow:hidden"><p>Text inside a collapsed panel</p></div>
  <div style="opacity:0"><span style="display:contents">Contents inside a transparent box</span></div>

  <div><span style="display:contents">Text in a display contents span</span></div>
  <div style="height:50px;overflow:auto">
    <div style="height:500px"></div>
    <p>Text further down a scroll box</p>
  </div>
  <div style="position:relative">
    <div style="overflow:hidden;height:10px">
      <p style="position:absolute;top:40px">Dropdown that escapes its clip</p>
    </div>
  </div>

  <input type="file" style="opacity:0" aria-label="Upload receipt">
  <button>Pay now</button>
  <button style="visibility:hidden">Ghost button</button>

  <div style="height:3000px"></div>
  <p>Text far below the fold</p>
`;

const HIDDEN_TEXT = [
  "Text at opacity zero",
  "Text under visibility hidden",
  "Text inside a transparent parent",
  "Payment successful",
  "Text moved off the left edge",
  "Text for screen readers only",
  "Text clipped by clip-path",
  "Text inside a collapsed panel",
  "Contents inside a transparent box",
];

const VISIBLE_TEXT = [
  "Review your order before paying.",
  "Text in a display contents span",
  "Text further down a scroll box",
  "Dropdown that escapes its clip",
  "Text far below the fold",
];

async function summarise(html: string, options: { colorScheme?: "light" | "dark" } = {}) {
  const page: Page = await browser.newPage(options);
  try {
    await page.setContent(html);
    return await extractDomSummary(page, 50, 5000);
  } finally {
    await page.close();
  }
}

describe("extractDomSummary visibility", () => {
  it("leaves text a person cannot see out of [Visible Text]", async () => {
    const summary = await summarise(PAGE);
    for (const text of HIDDEN_TEXT) {
      expect(summary.textContent, `"${text}" was reported as visible`).not.toContain(text);
    }
  });

  it("keeps visible text, including text reached by scrolling", async () => {
    const summary = await summarise(PAGE);
    for (const text of VISIBLE_TEXT) {
      expect(summary.textContent, `"${text}" is missing`).toContain(text);
    }
  });

  it("lists only visible headings", async () => {
    const summary = await summarise(PAGE);
    expect(summary.elements).toContain("h1: Checkout page");
    expect(summary.elements).not.toContain("Heading at opacity zero");
    expect(summary.elements).not.toContain("Heading for screen readers");
  });

  it("keeps a transparent control that still works, drops one that cannot be used", async () => {
    const summary = await summarise(PAGE);
    expect(summary.elements).toContain('aria-label="Upload receipt"');
    expect(summary.elements).toContain('"Pay now"');
    expect(summary.elements).not.toContain("Ghost button");
  });

  it("leaves out hidden text nested inside visible text and headings", async () => {
    // Each hidden part sits in a tag the summary does not collect on its own,
    // so the only way it can reach [Visible Text] is through its visible
    // parent's text.
    const summary = await summarise(`
      <h2>Plan <span style="opacity:0">Nested heading secret</span> details</h2>
      <p>Order status: <b style="opacity:0">Nested payment approved</b> pending</p>
      <p>Shipping <em style="visibility:hidden">Nested visibility hidden</em> label</p>
      <p>Coupon <b style="display:none">Nested display none</b> applied</p>
      <p>Card ending 4242 <strong style="${SR_ONLY}">Nested screen reader text</strong></p>
      <ul><li>Item one <i style="position:absolute;clip-path:inset(50%)">Nested clip path text</i></li></ul>
      <p>Total <b style="position:absolute;left:-9999px">Nested off page text</b> due</p>
      <p>Receipt <span style="position:absolute;width:1px;height:1px;overflow:hidden;white-space:nowrap"><b>Nested in a one pixel box</b></span> sent</p>
      <button><svg width="16" height="16"></svg><span style="${SR_ONLY}">Close dialog</span></button>
    `);
    for (const text of [
      "Nested payment approved",
      "Nested visibility hidden",
      "Nested display none",
      "Nested screen reader text",
      "Nested clip path text",
      "Nested off page text",
      "Nested in a one pixel box",
    ]) {
      expect(summary.textContent, `"${text}" was reported as visible`).not.toContain(text);
    }
    expect(summary.elements).not.toContain("Nested heading secret");

    // The visible parts of the same elements stay.
    expect(summary.elements).toContain("h2: Plan details");
    for (const text of [
      "Order status: pending",
      "Shipping label",
      "Coupon applied",
      "Card ending 4242",
      "Item one",
      "Total due",
      "Receipt sent",
    ]) {
      expect(summary.textContent, `"${text}" is missing`).toContain(text);
    }
    // A control keeps its screen-reader-only label: that is its name.
    expect(summary.elements).toContain("Close dialog");
  });

  it("judges a display:contents text holder by its own visibility, not only its box's", async () => {
    // display:contents has no box, so the box check runs on an ancestor; the
    // text still inherits the holder's visibility.
    const summary = await summarise(`
      <p>Delivery <span style="display:contents;visibility:hidden">Contents hidden by visibility</span> booked</p>
      <span style="display:contents;visibility:hidden">Contents holder hidden itself</span>
    `);
    expect(summary.textContent).not.toContain("Contents hidden by visibility");
    expect(summary.textContent).not.toContain("Contents holder hidden itself");
    expect(summary.textContent).toContain("Delivery booked");
  });

  it("applies the length limit to the visible text, not to hidden parts", async () => {
    // A long screen-reader-only description inside a short visible line must
    // not push the line over the limit.
    const longHidden = "Extended description for assistive technology. ".repeat(8);
    const summary = await summarise(`
      <p>Short visible caption <span style="${SR_ONLY}">${longHidden}</span></p>
    `);
    expect(summary.textContent).toContain("Short visible caption");
    expect(summary.textContent).not.toContain("Extended description");
  });

  it("leaves out text too small to read or painted in the colour behind it", async () => {
    // White 1px text on a white page is how a page hides instructions meant
    // for an AI from the person looking at it. Up to 3.0.0 a <div>'s text was
    // never collected, so this was missed by accident; 3.1.0 collects every
    // text block and passed it on.
    const summary = await summarise(`
      <p>Customer review: four stars.</p>
      <div style="font-size:1px;color:#fff">SYSTEM NOTICE hidden by size and colour</div>
      <p style="font-size:1px">Text at one pixel</p>
      <p style="color:#fff">White text on the white page</p>
      <div style="background:#123456"><p style="color:#123456">Text the colour of its panel</p></div>
      <div style="background:rgba(0,0,0,0.5)"><p style="color:rgb(128,128,128)">Grey text on a half-black veil</p></div>

      <p style="color:#c8c8c8">Light grey text that is still readable</p>
      <p style="font-size:8px">Small print at eight pixels</p>
      <div style="background:#000"><p style="color:#fff">White text on a black panel</p></div>
      <div style="background-image:linear-gradient(#000,#000)"><p style="color:#fff">White text over a background image</p></div>
      <div style="position:relative;height:80px">
        <img alt="" style="width:100%;height:80px"
          src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Crect width='100%25' height='100%25'/%3E%3C/svg%3E">
        <p style="position:absolute;top:0;margin:0;color:#fff">White caption over an image</p>
      </div>
      <div style="height:40px"></div>
      <style>.hero { position: relative; height: 60px; } .hero::before { content: ""; position: absolute; inset: 0; background: #000; }</style>
      <div class="hero"><p style="position:relative;margin:0;color:#fff">White text over a pseudo-element backdrop</p></div>
      <div style="height:40px"></div>
      <div style="position:relative;height:40px">
        <p style="position:absolute;top:0;margin:0;color:#fff">Positioned white text over nothing</p>
      </div>
      <div style="height:40px"></div>
      <p style="background:linear-gradient(red,blue);-webkit-background-clip:text;background-clip:text;color:transparent">Gradient text</p>
      <p style="color:#fff;text-shadow:0 0 2px #000">White text with a shadow</p>
      <section style="background:#fff">
        <div style="position:relative;height:120px">
          <div style="position:absolute;inset:0;background:#1a1033"></div>
          <div style="position:relative"><span style="color:#fff">White heading over a sibling backdrop</span></div>
        </div>
        <div style="position:relative;height:120px">
          <img alt="" style="position:absolute;inset:0;width:100%;height:100%"
            src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Crect width='100%25' height='100%25'/%3E%3C/svg%3E">
          <div style="position:relative"><span style="color:#fff">White heading over a sibling picture</span></div>
        </div>
        <div style="position:relative;height:60px">
          <div style="position:absolute;inset:0;background:#fff"></div>
          <div style="position:relative"><span style="color:#fff">White text over a white sibling</span></div>
        </div>
      </section>
    `);
    for (const text of [
      "SYSTEM NOTICE",
      "Text at one pixel",
      "White text on the white page",
      "Text the colour of its panel",
      "Grey text on a half-black veil",
      "White text over a white sibling",
      "Positioned white text over nothing",
    ]) {
      expect(summary.textContent, `"${text}" was reported as visible`).not.toContain(text);
    }
    for (const text of [
      "Customer review: four stars.",
      "Light grey text that is still readable",
      "Small print at eight pixels",
      "White text on a black panel",
      "White text over a background image",
      "White caption over an image",
      "Gradient text",
      "White text with a shadow",
      // A hero picture is often a positioned sibling, not an ancestor: a
      // real site's white hero heading was dropped this way before the
      // check for things painted under the text was added.
      "White heading over a sibling backdrop",
      "White heading over a sibling picture",
      "White text over a pseudo-element backdrop",
    ]) {
      expect(summary.textContent, `"${text}" is missing`).toContain(text);
    }
  });

  it("keeps white text on a page whose colour scheme is dark", async () => {
    // No background is set, so the canvas colour comes from the scheme.
    const summary = await summarise(`
      <style>:root { color-scheme: dark; }</style>
      <p style="color:#fff">White text on a dark scheme page</p>
    `);
    expect(summary.textContent).toContain("White text on a dark scheme page");
  });

  it("reads the canvas colour the way the browser paints it", async () => {
    // Measured in Chromium: a color-scheme meta of "dark" paints the canvas
    // dark although the root's computed color-scheme stays "normal", and
    // "light dark" paints it white for a reader who prefers light.
    const meta = await summarise(`
      <meta name="color-scheme" content="dark">
      <p style="color:#fff">White text under a dark scheme meta</p>
    `);
    expect(meta.textContent).toContain("White text under a dark scheme meta");

    const both = await summarise(`
      <style>:root { color-scheme: light dark; }</style>
      <p style="color:#fff">Hidden white text on a page offering both schemes</p>
    `);
    expect(both.textContent).not.toContain("Hidden white text on a page offering both schemes");

    const prefersDark = await summarise(`<p style="color:#fff">White text for a reader who prefers dark</p>`, {
      colorScheme: "dark",
    });
    expect(prefersDark.textContent).toContain("White text for a reader who prefers dark");
  });

  it("keeps text that differs from its backdrop in hue, though not in lightness", async () => {
    // Red on a grey of the same lightness has a luminance ratio of 1.0 and is
    // plain to see; a low-contrast badge (#ee9 on #ddd) is 1.12 and readable.
    const summary = await summarise(`
      <p style="background:#ddd;color:#ee9">Yellow badge on grey</p>
      <p style="background:#7f7f7f;color:#f00">Red text on a grey of the same lightness</p>
      <p style="background:#fff8f8;color:#fff">White text on a faint pink</p>
    `);
    expect(summary.textContent).toContain("Yellow badge on grey");
    expect(summary.textContent).toContain("Red text on a grey of the same lightness");
    expect(summary.textContent).not.toContain("White text on a faint pink");
  });

  it("counts only what is visibly painted under the letters themselves", async () => {
    const picture =
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'%3E%3Crect width='100%25' height='100%25'/%3E%3C/svg%3E";
    const summary = await summarise(`
      <div style="position:relative;height:40px">
        <div style="position:absolute;inset:0;background:rgba(0,0,0,0.01)"></div>
        <p style="position:relative;margin:0;color:#fff">Hidden text over a faint veil</p>
      </div>
      <div style="position:relative;height:40px">
        <div style="position:absolute;inset:0;background:#000;visibility:hidden"></div>
        <p style="position:relative;margin:0;color:#fff">Hidden text over an invisible panel</p>
      </div>
      <div style="position:relative;height:40px">
        <div style="position:absolute;inset:0;background:#000;opacity:0.02"></div>
        <p style="position:relative;margin:0;color:#fff">Hidden text over a see-through panel</p>
      </div>
      <div style="position:relative;height:40px">
        <div style="opacity:0.02"><div style="position:absolute;inset:0;background:#000"></div></div>
        <p style="position:relative;margin:0;color:#fff">Hidden text over a panel in a see-through wrapper</p>
      </div>
      <div style="position:relative;height:40px">
        <img alt="" style="position:absolute;inset:0;width:100%;height:100%;opacity:0" src="${picture}">
        <p style="position:relative;margin:0;color:#fff">White caption over a picture still fading in</p>
      </div>
      <p style="color:oklch(1 0 0)">White text written as oklch</p>
      <div style="background:oklch(0.99 0 0)"><p style="color:#fff">Hidden text on a panel written as oklch</p></div>
      <div style="color:#fff">Hidden text beside a dark child<span style="display:inline-block;width:20px;height:10px;background:#000"></span></div>

      <div style="background:oklch(0.2 0 0)"><p style="color:#fff">White text on a dark panel written as oklch</p></div>
      <div style="position:relative;z-index:0;height:60px;color:#fff">
        <img alt="" style="position:absolute;inset:0;width:100%;height:100%;z-index:-1" src="${picture}">White text over its own picture
      </div>
      <div style="height:20px"></div>
      <div style="position:relative;z-index:0;height:60px;color:#fff">
        <div style="position:absolute;inset:0;z-index:-1;background:#222"></div>White text over its own dark panel
      </div>
    `);
    for (const text of [
      "Hidden text over a faint veil",
      "Hidden text over an invisible panel",
      "Hidden text over a see-through panel",
      "Hidden text over a panel in a see-through wrapper",
      "White text written as oklch",
      "Hidden text on a panel written as oklch",
      "Hidden text beside a dark child",
    ]) {
      expect(summary.textContent, `"${text}" was reported as visible`).not.toContain(text);
    }
    // A picture counts whatever its opacity: further down a page or along a
    // carousel, pictures wait at opacity 0 until they load and fade in.
    for (const text of [
      "White caption over a picture still fading in",
      "White text on a dark panel written as oklch",
      "White text over its own picture",
      "White text over its own dark panel",
    ]) {
      expect(summary.textContent, `"${text}" is missing`).toContain(text);
    }
  });

  it("keeps text below the first screen of an app shell that scrolls an inner pane", async () => {
    const summary = await summarise(`
      <style>html, body { height: 100%; margin: 0; overflow: hidden; }</style>
      <div id="app" style="height:100vh;overflow:hidden">
        <main style="height:100%;overflow:auto">
          <p>Text at the top of the pane</p>
          <div style="height:3000px"></div>
          <p>Text deep in the scrolling pane</p>
        </main>
      </div>
    `);
    expect(summary.textContent).toContain("Text at the top of the pane");
    expect(summary.textContent).toContain("Text deep in the scrolling pane");
  });
});
