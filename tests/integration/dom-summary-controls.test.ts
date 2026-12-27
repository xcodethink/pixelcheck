/**
 * What the DOM summary says about the state of a form control: whether a
 * checkbox or radio is checked, which options of a multiple select are
 * selected, what an ARIA widget reports, and how much of a long value it
 * shows.
 *
 * Before this was fixed, a checkbox read `value="on"` whether it was
 * checked or not, so a summary taken after clicking it was identical to the
 * one before; a multiple select showed only its first selected option; ARIA
 * states were not shown; and an input value over 30 characters was cut with
 * no mark, so a 37-character email address looked as if the page had
 * dropped its end.
 *
 * The collection runs inside `page.evaluate`, so only a real browser can
 * show whether it works.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { chromium, type Browser, type Page } from "playwright";

import { extractDomSummary } from "../../src/agent/dom-summary.js";

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

async function withPage<T>(html: string, fn: (page: Page) => Promise<T>): Promise<T> {
  const page = await browser.newPage();
  try {
    await page.setContent(html);
    return await fn(page);
  } finally {
    await page.close();
  }
}

async function controlLines(html: string): Promise<string[]> {
  return withPage(html, async (page) => (await extractDomSummary(page, 50, 5000)).elements.split("\n"));
}

function lineFor(lines: string[], id: string): string {
  const found = lines.filter((l) => l.startsWith(`<`) && new RegExp(`^<[a-z]+#${id}[ >]`).test(l));
  expect(found, `one line for #${id} in:\n${lines.join("\n")}`).toHaveLength(1);
  return found[0]!;
}

describe("checkboxes and radios", () => {
  it("says whether a checkbox is checked, unchecked or mixed", async () => {
    const lines = await controlLines(`
      <input type="checkbox" id="cb_on" checked>
      <input type="checkbox" id="cb_off">
      <input type="checkbox" id="cb_mixed">
      <script>document.getElementById("cb_mixed").indeterminate = true;</script>
    `);
    expect(lineFor(lines, "cb_on")).toBe('<input#cb_on type="checkbox" [checked]>');
    expect(lineFor(lines, "cb_off")).toBe('<input#cb_off type="checkbox" [unchecked]>');
    expect(lineFor(lines, "cb_mixed")).toBe('<input#cb_mixed type="checkbox" [mixed]>');
  });

  it('does not show the browser\'s default "on" as a value', async () => {
    const lines = await controlLines(`
      <input type="checkbox" id="plain">
      <input type="checkbox" id="named" value="newsletter" checked>
    `);
    expect(lineFor(lines, "plain")).not.toContain("value=");
    expect(lineFor(lines, "named")).toBe('<input#named type="checkbox" [checked]> value="newsletter"');
  });

  it("says which radio of a group is checked", async () => {
    const lines = await controlLines(`
      <input type="radio" name="g" id="r1" value="a">
      <input type="radio" name="g" id="r2" value="b" checked>
    `);
    expect(lineFor(lines, "r1")).toBe('<input#r1 type="radio" [unchecked]> value="a"');
    expect(lineFor(lines, "r2")).toBe('<input#r2 type="radio" [checked]> value="b"');
  });

  it("changes when the checkbox is clicked", async () => {
    await withPage(`<input type="checkbox" id="agree">`, async (page) => {
      const before = (await extractDomSummary(page, 50, 5000)).elements;
      await page.click("#agree");
      const after = (await extractDomSummary(page, 50, 5000)).elements;
      expect(before).toContain("[unchecked]");
      expect(after).toContain("[checked]");
      expect(after).not.toBe(before);
    });
  });

  it("reports the live state, not the attribute the page was served with", async () => {
    const lines = await controlLines(`
      <input type="checkbox" id="was_on" checked>
      <script>document.getElementById("was_on").checked = false;</script>
    `);
    expect(lineFor(lines, "was_on")).toContain("[unchecked]");
  });
});

describe("ARIA states", () => {
  it("shows aria-checked on a custom checkbox, radio and switch", async () => {
    const lines = await controlLines(`
      <div role="checkbox" id="a_on" aria-checked="true" tabindex="0">Terms</div>
      <div role="checkbox" id="a_off" aria-checked="false" tabindex="0">News</div>
      <div role="checkbox" id="a_mixed" aria-checked="mixed" tabindex="0">All</div>
      <div role="switch" id="sw" aria-checked="true" tabindex="0">Dark mode</div>
      <div role="radio" id="ra" aria-checked="false" tabindex="0">Option</div>
    `);
    expect(lineFor(lines, "a_on")).toBe('<div#a_on role="checkbox" [checked]> "Terms"');
    expect(lineFor(lines, "a_off")).toBe('<div#a_off role="checkbox" [unchecked]> "News"');
    expect(lineFor(lines, "a_mixed")).toBe('<div#a_mixed role="checkbox" [mixed]> "All"');
    expect(lineFor(lines, "sw")).toBe('<div#sw role="switch" [checked]> "Dark mode"');
    expect(lineFor(lines, "ra")).toBe('<div#ra role="radio" [unchecked]> "Option"');
  });

  it("shows aria-pressed and aria-expanded on buttons", async () => {
    const lines = await controlLines(`
      <button id="p_on" aria-pressed="true">Bold</button>
      <button id="p_off" aria-pressed="false">Italic</button>
      <button id="e_open" aria-expanded="true">Menu</button>
      <button id="e_shut" aria-expanded="false">More</button>
      <button id="none">Plain</button>
    `);
    expect(lineFor(lines, "p_on")).toBe('<button#p_on [pressed]> "Bold"');
    expect(lineFor(lines, "p_off")).toBe('<button#p_off [not pressed]> "Italic"');
    expect(lineFor(lines, "e_open")).toBe('<button#e_open [expanded]> "Menu"');
    expect(lineFor(lines, "e_shut")).toBe('<button#e_shut [collapsed]> "More"');
    expect(lineFor(lines, "none")).toBe('<button#none> "Plain"');
  });

  it("ignores a state value the page made up", async () => {
    const lines = await controlLines(`
      <button id="odd" aria-pressed="yes] [checked">Odd</button>
    `);
    expect(lineFor(lines, "odd")).toBe('<button#odd> "Odd"');
  });

  it("keeps [disabled] next to the state", async () => {
    const lines = await controlLines(`<input type="checkbox" id="off" checked disabled>`);
    expect(lineFor(lines, "off")).toBe('<input#off type="checkbox" [disabled] [checked]>');
  });
});

describe("selects", () => {
  it("lists every selected option of a multiple select", async () => {
    const lines = await controlLines(`
      <select id="msel" multiple>
        <option value="M1" selected>M1</option>
        <option value="M2">M2</option>
        <option value="M3" selected>M3</option>
      </select>
    `);
    const line = lineFor(lines, "msel");
    expect(line).toContain('selected=["M1", "M3"]');
    expect(line).not.toContain("value=");
  });

  it("says so when a multiple select has nothing selected", async () => {
    const lines = await controlLines(`
      <select id="none" multiple><option value="a">A</option><option value="b">B</option></select>
    `);
    expect(lineFor(lines, "none")).toContain("selected=[]");
  });

  it("counts the selected options it does not list", async () => {
    const options = Array.from({ length: 14 }, (_, i) => `<option value="v${i}" selected>o${i}</option>`).join("");
    const lines = await controlLines(`<select id="many" multiple>${options}</select>`);
    const line = lineFor(lines, "many");
    expect(line).toContain('"v0", "v1"');
    expect(line).toContain('"v9"');
    expect(line).not.toContain('"v10"');
    expect(line).toContain("(14 selected)");
  });

  it("marks a selected option value it cut", async () => {
    const long = "v".repeat(150);
    const lines = await controlLines(`
      <select id="cut" multiple><option value="${long}" selected>x</option><option value="b" selected>y</option></select>
    `);
    expect(lineFor(lines, "cut")).toContain(`selected=["${"v".repeat(100)}…", "b"]`);
  });

  it("still shows the one value of a single select", async () => {
    const lines = await controlLines(`
      <select id="one"><option value="v1">One</option><option value="v2" selected>Two</option></select>
    `);
    expect(lineFor(lines, "one")).toContain('value="v2"');
  });

  it("names a single select by the option it shows, and counts its options", async () => {
    const lines = await controlLines(`
      <select id="two"><option value="1">Label One</option><option value="2" selected>Label Two</option></select>
      <select id="lab"><option value="x" label="Shown label">other text</option></select>
      <select id="empty"></select>
    `);
    expect(lineFor(lines, "two")).toBe('<select#two type="select-one"> "Label Two" value="2" options: 2');
    // The label attribute is what the browser draws.
    expect(lineFor(lines, "lab")).toBe('<select#lab type="select-one"> "Shown label" value="x" options: 1');
    expect(lineFor(lines, "empty")).toBe('<select#empty type="select-one"> options: 0');
  });

  it("does not run the options of a multiple select together", async () => {
    const lines = await controlLines(`
      <select id="multi" multiple><option value="a" selected>Alpha</option><option value="b">Beta</option></select>
    `);
    expect(lineFor(lines, "multi")).toBe('<select#multi type="select-multiple"> selected=["a"] options: 2');
  });

  it("follows the selection when it changes", async () => {
    const [before, after] = await withPage(
      `<select id="s"><option value="1">Label One</option><option value="2">Label Two</option></select>`,
      async (page) => {
        const first = (await extractDomSummary(page, 50, 5000)).elements;
        await page.selectOption("#s", "2");
        return [first, (await extractDomSummary(page, 50, 5000)).elements];
      },
    );
    expect(before).toContain('"Label One" value="1"');
    expect(after).toContain('"Label Two" value="2"');
  });

  it("does not show which option of a sensitive single select is chosen", async () => {
    const lines = await controlLines(`
      <select id="q" name="security_code"><option value="11">Eleven</option><option value="12" selected>Twelve</option></select>
    `);
    expect(lineFor(lines, "q")).toBe('<select#q type="select-one"> value="[redacted]" options: 2');
  });

  it("does not list the selected options of a sensitive field", async () => {
    const lines = await controlLines(`
      <select id="s" name="card_number" multiple><option value="4242" selected>x</option></select>
    `);
    const line = lineFor(lines, "s");
    expect(line).not.toContain("4242");
    expect(line).toContain('value="[redacted]"');
  });
});

describe("long values and labels", () => {
  const FORTY_FIVE = "0123456789".repeat(4) + "01234";
  const LONG = "abcdefghij".repeat(15);

  it("shows a 45-character value whole", async () => {
    const lines = await controlLines(`<input id="f2" value="${FORTY_FIVE}">`);
    expect(lineFor(lines, "f2")).toBe(`<input#f2 type="text"> value="${FORTY_FIVE}"`);
  });

  it("marks a value it cut, with the full length", async () => {
    const lines = await controlLines(`<input id="long" value="${LONG}">`);
    expect(lineFor(lines, "long")).toBe(`<input#long type="text"> value="${LONG.slice(0, 100)}…" (150 characters)`);
  });

  it("marks a cut textarea value the same way", async () => {
    const lines = await controlLines(`<textarea id="ta">${LONG}</textarea>`);
    const line = lineFor(lines, "ta");
    expect(line).toContain(`value="${LONG.slice(0, 100)}…" (150 characters)`);
  });

  it("does not cut through the middle of an emoji", async () => {
    const value = "a".repeat(99) + "😀" + "tail";
    const lines = await controlLines(`<input id="emo" value="${value}">`);
    const line = lineFor(lines, "emo");
    expect(line).toContain(`value="${"a".repeat(99)}…" (105 characters)`);
    expect(line).not.toMatch(/\\ud83d/i);
  });

  it("marks a control label it cut", async () => {
    const label = "Long label ".repeat(8).trim();
    const lines = await controlLines(`<button id="b">${label}</button>`);
    expect(label.length).toBeGreaterThan(60);
    expect(lineFor(lines, "b")).toBe(`<button#b> "${label.slice(0, 60).trimEnd()}…"`);
  });

  it("leaves a label of exactly 60 characters unmarked", async () => {
    const label = "x".repeat(60);
    const lines = await controlLines(`<button id="b">${label}</button>`);
    expect(lineFor(lines, "b")).toBe(`<button#b> "${label}"`);
  });

  it("keeps a sensitive value masked, with no length", async () => {
    const lines = await controlLines(`<input type="password" id="pw" value="${LONG}">`);
    expect(lineFor(lines, "pw")).toBe('<input#pw type="password"> value="[redacted]"');
  });
});

describe("which elements count as controls", () => {
  it("lists a summary, an editable area and a block with an onclick attribute", async () => {
    const lines = await controlLines(`
      <details id="d"><summary id="closed">Shipping</summary><p>Two days</p></details>
      <details open><summary id="opened">Returns</summary><p>Thirty days</p></details>
      <div id="editor" contenteditable>Write here</div>
      <div id="editor2" contenteditable="plaintext-only">Notes</div>
      <div id="fixed" contenteditable="false">Read only</div>
      <div id="clicky" onclick="void 0">Open menu</div>
    `);
    expect(lineFor(lines, "closed")).toBe('<summary#closed [collapsed]> "Shipping"');
    expect(lineFor(lines, "opened")).toBe('<summary#opened [expanded]> "Returns"');
    expect(lineFor(lines, "editor")).toBe('<div#editor [editable]> "Write here"');
    expect(lineFor(lines, "editor2")).toBe('<div#editor2 [editable]> "Notes"');
    expect(lineFor(lines, "clicky")).toBe('<div#clicky> "Open menu"');
    expect(lines.filter((l) => l.startsWith("<"))).toHaveLength(5);
    expect(lines).toContain("[Interactive Elements] (5)");
    // Their words are also the page's text, in order.
    const text = lines.slice(lines.indexOf("[Visible Text]") + 1);
    expect(text).toEqual(["Shipping", "Returns", "Thirty days", "Write here", "Notes", "Read only", "Open menu"]);
  });

  it("leaves out an anchor nothing makes usable, and keeps its text", async () => {
    const lines = await controlLines(`
      <p><a id="bare">Section name</a></p>
      <a id="link" href="/x">Link</a>
      <a id="role" role="button">Role</a>
      <a id="tab" tabindex="0">Tab</a>
      <a id="click" onclick="void 0">Click</a>
      <svg width="50" height="20"><a id="svg" xlink:href="/y"><text y="15">Svg</text></a></svg>
    `);
    const controls = lines.filter((l) => l.startsWith("<"));
    expect(controls.map((l) => /#([a-z]+)/.exec(l)?.[1])).toEqual(["link", "role", "tab", "click", "svg"]);
    expect(lines).toContain("Section name");
  });

  it("does not list a summary outside a details, or a click handler on the whole page", async () => {
    const lines = await withPage(
      `<body onclick="void 0"><p>Plain text</p><summary id="loose">Loose</summary></body>`,
      async (page) => (await extractDomSummary(page, 50, 5000)).elements.split("\n"),
    );
    expect(lines).toContain("[Interactive Elements] (none)");
    expect(lines).toContain("Plain text");
    expect(lines).toContain("Loose");
  });

  it("keeps the cells of a clickable table row apart, in its name and in the text", async () => {
    const lines = await controlLines(
      `<table><tr id="row" onclick="void 0"><td>Tea</td><td>2</td><td>$4</td></tr></table>`,
    );
    expect(lineFor(lines, "row")).toBe('<tr#row> "Tea 2 $4"');
    expect(lines).toContain("Tea | 2 | $4");
  });
});
