/**
 * The names of form fields in the DOM summary: `<input type="text"
 * label="Town">`. A field used to be shown without the label a person reads
 * beside it, so three text fields of a form were told apart only by asking
 * for `refs`, which has the names. Both must say the same name, and neither
 * may show what is typed into a field.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright";

import { extractDomSummary } from "../../src/agent/dom-summary.js";
import { takeRefs } from "../../src/core/refs/snapshot.js";

let browser: Browser;
let page: Page;

beforeAll(async () => {
  browser = await chromium.launch();
  page = await browser.newPage();
});
afterAll(async () => {
  await browser?.close();
});

const controls = async (html: string): Promise<string[]> => {
  await page.setContent(html);
  const { elements } = await extractDomSummary(page, 50, 5000);
  return elements.split("\n").filter((line) => line.startsWith("<"));
};

/** Each field with the name a person, or a screen reader, has for it. */
const NAMED: ReadonlyArray<[what: string, html: string, name: string]> = [
  ["a label around it", `<label>Name <input></label>`, "Name"],
  ["a label for it", `<label for="a">Your message</label><textarea id="a"></textarea>`, "Your message"],
  ["a label of a list", `<label>Country <select><option>Wales</option><option selected>Malta</option></select></label>`, "Country"],
  ["a label of a checkbox", `<label><input type="checkbox"> I agree to the <a href="/t">terms</a></label>`, "I agree to the terms"],
  ["a label of a radio button", `<input type="radio" id="r"><label for="r">Pay later</label>`, "Pay later"],
  ["a label of a file", `<label>Photo <input type="file"></label>`, "Photo"],
  ["two labels", `<label for="b">Phone</label><label for="b">(mobile)</label><input id="b" type="tel">`, "Phone (mobile)"],
  ["another element that names it", `<span id="t">Town</span><input aria-labelledby="t">`, "Town"],
  ["several elements that name it", `<b id="t1">Billing</b><b id="t2">Street</b><input aria-labelledby="t1 t2">`, "Billing Street"],
  ["aria-labelledby before aria-label and label", `<i id="t3">First</i><label>Third <input aria-labelledby="t3" aria-label="Second"></label>`, "First"],
  ["aria-label before a label", `<label>Shown <input aria-label="Spoken"></label>`, "Spoken"],
  ["a label before a placeholder", `<label>Email <input type="email" placeholder="you@example.com"></label>`, "Email"],
  ["a placeholder when there is nothing else", `<input type="search" placeholder="Search the shop">`, "Search the shop"],
  ["a label with blocks in it", `<label><div>Card</div><div>on file</div><input type="checkbox"></label>`, "Card on file"],
  ["a label with a picture", `<label><img alt="Dark" src="data:,"> mode <input type="checkbox"></label>`, "Dark mode"],
  ["a label with a hidden part", `<label>Size <span style="display:none">not shown</span><span aria-hidden="true">*</span><input></label>`, "Size"],
  ["a label for the eye of nobody", `<label for="h" style="position:absolute;width:1px;height:1px;overflow:hidden">Quantity</label><input id="h" type="number">`, "Quantity"],
  ["a label that is not displayed", `<label for="d" style="display:none">Coupon</label><input id="d">`, "Coupon"],
  ["a label with another field in it", `<label><input type="checkbox"> Remind me in <input value="secret-5" aria-label="days"> days</label>`, "Remind me in … days"],
  ["a label with an editable part", `<label for="e">Reply to <span contenteditable>secret-words</span> now</label><input id="e">`, "Reply to … now"],
  ["a long label", `<label>${"All of the terms and conditions ".repeat(8)}<input></label>`, `${"All of the terms and conditions ".repeat(8).slice(0, 79)}…`],
  ["a long label of what one agrees to", `<label>${"All of the terms and conditions ".repeat(8)}<input type="checkbox"></label>`, `${"All of the terms and conditions ".repeat(8).slice(0, 199)}…`],
  ["a long label with a space where it is cut", `<label>${"a".repeat(200)} and more <input type="checkbox"></label>`, `${"a".repeat(199)}…`],
  ["a long label with an address that holds a password where it is cut", `<label>${"a ".repeat(90)}https://me:secret-words@a.example/ <input type="checkbox"></label>`, `${"a ".repeat(90)}https://a.example/`],
  ["a long label of a checkbox with a role that does not exist", `<label>${"All of the terms ".repeat(8)}<input type="checkbox" role="tickbox"></label>`, "All of the terms ".repeat(8).trim()],
  ["a long label of a checkbox with a choice of roles", `<label>${"All of the terms ".repeat(8)}<input type="checkbox" role="tickbox switch"></label>`, "All of the terms ".repeat(8).trim()],
  ["a label with an address that holds a token", `<label>Send to https://a.example/cb?token=abcdef123456 <input></label>`, "Send to https://a.example/cb?token=[redacted]"],
];

describe("the name of a field in the DOM summary", () => {
  it.each(NAMED)("%s", async (_what, html, name) => {
    const lines = await controls(html);
    const field = lines.find((line) => /^<(?:input|select|textarea)/.test(line))!;
    const said = /(?<!aria-)label=("(?:[^"\\]|\\.)*")/.exec(field) ?? /aria-label=("(?:[^"\\]|\\.)*")/.exec(field) ?? /placeholder=("(?:[^"\\]|\\.)*")/.exec(field);
    expect(said && JSON.parse(said[1]!), field).toBe(name);
    // The same as `refs` says, which has it from Playwright.
    const { refs } = await takeRefs(page, { remember: false });
    const inRefs = refs.find((r) => !["link", "clickable"].includes(r.role) && r.name !== "days")!;
    expect(inRefs.name).toBe(name);
    expect(field).not.toContain("secret");
  });

  // `refs` has no name here: Playwright leaves out one of more than 900 characters.
  it("is whole when credentials are taken out of it, however long it is", async () => {
    const label = `https://a.example/?token=${"x".repeat(950)} or https://me:your-key-here@b.example/ for 5 a month`;
    expect(await controls(`<label>${label} <input type="checkbox"></label>`)).toEqual(['<input type="checkbox" label="https://a.example/?token=[redacted] or https://b.example/ for 5 a month" [unchecked]>']);
  });

  it("is not there twice when it is long", async () => {
    const terms = "All of the terms ".repeat(8).trim();
    expect(await controls(`<b id="t">${terms}</b><input type="checkbox" aria-labelledby="t" aria-label="${terms}">`)).toEqual([`<input type="checkbox" aria-label="${terms}" [unchecked]>`]);
  });

  it("is in the line of the field, before what it holds", async () => {
    expect(await controls(`<label>Name <input name="name" value="Ann" required></label><label>Country <select><option value="mt">Malta</option></select></label>`)).toEqual([
      '<input type="text" label="Name" [required]> value="Ann"',
      '<select type="select-one" label="Country"> "Malta" value="mt" options: 1',
    ]);
  });

  it("is not said twice", async () => {
    expect(
      await controls(`
        <label>Town <input placeholder="Town"></label>
        <label>Name <input aria-label="Name"></label>
        <h2 id="h">Close</h2><button aria-labelledby="h">Close</button>
        <input type="submit" value="Send">`),
    ).toEqual([
      '<input type="text" placeholder="Town">',
      '<input type="text" aria-label="Name">',
      '<button> "Close"',
      '<input> value="Send"',
    ]);
  });

  it("does not show what was masked, in the field or in its label", async () => {
    const lines = await controls(`
      <label>Card number <input value="4111-secret"></label>
      <label>Password <input type="password" value="hunter2-secret"></label>
      <label>Password <input value="hunter3-secret"> again <input type="password" value="hunter4-secret"></label>`);
    expect(lines.join("\n")).not.toContain("secret");
    expect(lines[0]).toBe('<input type="text" label="Card number"> value="[redacted]"');
    expect(lines[1]).toBe('<input type="password" label="Password"> value="[redacted]"');
  });
});
