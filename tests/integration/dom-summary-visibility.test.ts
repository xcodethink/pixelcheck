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

async function summarise(html: string) {
  const page: Page = await browser.newPage();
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
