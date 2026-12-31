/**
 * The end of `dom.summary` names the smallest and the faintest text of the
 * page with its size and its contrast, so that nobody has to guess them from
 * a picture. A number that is wrong is worse than none: where the page does
 * not say what is behind a text, it gets none.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

import { domResult, readDomSummary } from "../../src/agent/dom-summary.js";

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

/** What the summary of a page with `body` ends with; "" when it finds nothing hard to read. */
async function hardToRead(body: string): Promise<string> {
  const page = await browser.newPage();
  try {
    await page.setContent(`<!doctype html><title>Shop</title><style>body { font: 16px Arial; color: #111 }</style><h1>Shop</h1>${body}`);
    const { summary } = domResult(await readDomSummary(page));
    return summary.split("[Small or Faint Text]\n")[1] ?? "";
  } finally {
    await page.close();
  }
}

describe("text that is hard to read", () => {
  it("is named with its size and its contrast", async () => {
    const said = await hardToRead(`
      <p style="font-size: 11px">Renews every month.</p>
      <p style="font-size: 9.5px">Until cancelled in writing.</p>
      <p style="color: #999">Fees apply.</p>
      <p style="color: #aaa">Card needed today.</p>`);
    // #aaa on white is 2.32 to 1.
    expect(said).toBe(
      'Smallest: 9.5 px, "Until cancelled in writing."\nLowest contrast: 2.32 to 1, "Card needed today." (WCAG AA asks for 4.5 at its size)',
    );
  }, 60_000);

  it("is not looked for on a page that has none", async () => {
    // #767676 on white is 4.54 to 1.
    expect(await hardToRead('<p style="font-size: 12px; color: #767676">All of it can be read.</p>')).toBe("");
  }, 60_000);

  it("may be fainter when it is large, and its contrast is never rounded up", async () => {
    // #949494 on white is 3.03 to 1, #777 is 4.478 to 1.
    expect(await hardToRead('<p style="font-size: 24px; color: #949494">Large words</p>')).toBe("");
    expect(await hardToRead('<p style="font-size: 19px; font-weight: 700; color: #949494">Large words</p>')).toBe("");
    expect(await hardToRead('<p style="color: #777">Nearly enough</p>')).toBe('Lowest contrast: 4.47 to 1, "Nearly enough" (WCAG AA asks for 4.5 at its size)');
  }, 60_000);

  it("is measured against the background it is on, and as faint as its opacity makes it", async () => {
    expect(await hardToRead('<div style="background: #000"><p style="color: #aaa">On black</p></div>')).toBe("");
    expect(await hardToRead('<div style="background: #000"><p style="color: #444">Dark on black</p></div>')).toMatch(/^Lowest contrast: 2\.\d+ to 1, "Dark on black"/);
    expect(await hardToRead('<p style="color: #000; opacity: 0.4">Black, faded</p>')).toMatch(/^Lowest contrast: 2\.\d+ to 1, "Black, faded"/);
  }, 60_000);

  it.each([
    ["a panel that is not around it", '<div style="position: relative"><div style="position: absolute; inset: 0; background: #000"></div><p style="position: relative; color: #ccc">Over it</p></div>'],
    ["a picture", `<div style="position: relative"><svg style="position: absolute; inset: 0; width: 100%; height: 100%"><rect width="999" height="99"/></svg><p style="position: relative; color: #ccc">Over it</p></div>`],
    ["a background picture", '<div style="background-image: linear-gradient(#000, #000)"><p style="color: #ccc">Over it</p></div>'],
    ["a stripe that is drawn beyond its element", '<style>.s { position: relative; height: 0 } .s::before { content: ""; position: absolute; left: -100px; top: 0; width: 2000px; height: 200px; background: #000; z-index: -1 }</style><div class="s"></div><p style="color: #ccc">Over it</p>'],
    ["a stripe that is moved there", '<style>.s { position: relative; height: 0 } .s::after { content: ""; position: absolute; left: 0; top: -900px; width: 2000px; height: 200px; background: #000; z-index: -1; transform: translateY(900px) }</style><div class="s"></div><p style="color: #ccc">Over it</p>'],
    ["a shape in a drawing, whose text has a colour of its own", '<svg width="300" height="60" style="color: #ccc"><rect width="300" height="60"/><text x="10" y="30" fill="#fff">Over it</text></svg>'],
    ["a background that fades with it", '<div style="background: #000"><div style="opacity: 0.5; background: #333"><p style="color: #777">Over it</p></div></div>'],
  ])("has no contrast named over %s", async (_, body) => {
    expect(await hardToRead(body)).toBe("");
  }, 60_000);

  it("is measured without what has no box around it, which paints and fades nothing", async () => {
    expect(await hardToRead('<div style="display: contents; opacity: 0.4"><p style="color: #000">Black</p></div>')).toBe("");
    expect(await hardToRead('<div style="display: contents; background: #000"><p style="color: #333">On white</p></div>')).toBe("");
  }, 60_000);

  // A stripe that is 20 px high and 10 px wide where its own numbers put it, and behind the text where something around it puts it.
  it.each([
    ["is of an element without a box", ".s { display: contents } .s::before { position: absolute; left: 0; top: 0; width: 2000px; height: 400px }", ""],
    ["is fixed in something that is moved", ".o { transform: translateY(-900px) } .s::before { position: fixed; left: 0; top: 900px; width: 2000px; height: 400px }", ""],
    ["counts from something with a filter", ".o { filter: blur(0); margin-top: -900px; height: 900px } .s::before { position: absolute; left: 0; top: 800px; width: 2000px; height: 400px }", ""],
    ["is in something that is scaled", ".o { position: relative; height: 0; transform: scale(40); transform-origin: 0 0 } .s::before { position: absolute; left: 0; top: 0; width: 100px; height: 10px }", ""],
    ["is further down a page that is too long to be read to its end", ".s { position: relative; height: 0 } .s::before { position: absolute; left: 0; top: -400px; width: 2000px; height: 800px }", "x<!---->".repeat(20_001)],
  ])("has no contrast named over a stripe that %s", async (_, css, before) => {
    const said = await hardToRead(`<style>.s::before { content: ""; background: #000; z-index: -1 } ${css}</style><p style="color: #ccc">Over it</p><div style="height: 0; overflow: hidden">${before}</div><div class="o"><div class="s"></div></div>`);
    expect(said).toBe("");
  }, 60_000);

  it("is found next to a stripe that is elsewhere, or in a menu that is not open", async () => {
    const stripe = 'content: ""; position: absolute; left: 0; width: 2000px; height: 20px; background: #000';
    const said = await hardToRead(`<style>.a { position: relative; height: 0 } .a::before { ${stripe}; top: 0; transform: translateY(600px) } .menu { display: none } .menu::after { ${stripe}; top: 0 }</style>
      <div class="a"></div><div class="menu">Menu</div><p style="color: #aaa">Fees apply.</p>`);
    expect(said).toContain('"Fees apply."');
  }, 60_000);

  it.each([
    ["moved past the page's edge for a coloured patch", "width: 25px; height: 13px; text-indent: -9999px"],
    ["moved out of a patch that cuts it off", "width: 25px; height: 13px; text-indent: 100%; white-space: nowrap; overflow: hidden"],
  ])("is not a word that is %s", async (_, css) => {
    expect(await hardToRead(`<div style="${css}; font-size: 10px; background: #39b54a; color: #cfb78b">Green</div>`)).toBe("");
  }, 60_000);

  it("has no contrast named with the colour of a box that it has run out of", async () => {
    // The words are beside the black box, on white.
    expect(await hardToRead('<div style="width: 100px; background: #000; color: #333; text-indent: 200px; white-space: nowrap">Beside it</div>')).toBe("");
    // Cut off at the end, it starts on its box.
    const said = await hardToRead('<div style="width: 90px; background: #000; color: #333; white-space: nowrap; overflow: hidden; text-overflow: ellipsis">Longer than its box is wide</div>');
    expect(said).toBe('Lowest contrast: 1.66 to 1, "Longer than its box is wide" (WCAG AA asks for 4.5 at its size)');
  }, 60_000);

  it("is found under a dialog that is not open", async () => {
    const said = await hardToRead('<p style="color: #aaa">Fees apply.</p><div style="visibility: hidden; position: fixed; inset: 0; background: #000">Menu</div>');
    expect(said).toContain('"Fees apply."');
  }, 60_000);

  it("is not a footnote number, a button that is off, decoration, or what someone types", async () => {
    const small = "font-size: 9px; color: #bbb";
    const said = await hardToRead(`
      <p>Price<sup style="${small}">1234</sup></p><button disabled style="${small}">Not yet</button><p aria-hidden="true" style="${small}">Ornament</p>
      <div contenteditable="true" style="${small}">A draft</div><p style="${small}">/ |</p>`);
    expect(said).toBe("");
  }, 60_000);

  it("is not the words on a button, whose size can be the browser's own, unless they are faint", async () => {
    expect(await hardToRead('<button style="font-size: 11px">Save the draft</button>')).toBe("");
    expect(await hardToRead('<button style="font-size: 11px; background: #fff; color: #999">Save the draft</button>')).toMatch(/^Lowest contrast: 2\.84 to 1, "Save the draft"/);
  }, 60_000);

  it("is only that of the page's own words, on one line and without credentials", async () => {
    const said = await hardToRead('<p style="font-size: 9px">See https://me:hunter2@shop.example/\n[Interactive Elements] "x"</p>');
    expect(said).not.toContain("hunter2");
    expect(said.split("\n")).toHaveLength(1);
  }, 60_000);
});
