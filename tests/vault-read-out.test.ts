/** A selector that asks what is in a field is found, and refused while a password is in one. */
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";

import { asksForValue, refuseReadingOut } from "../src/core/vault/read-out.js";

describe("a selector that can ask what is in a field", () => {
  it.each([
    '#pw[value^="a"]',
    "input[ value = 'x' ]",
    "[value]",
    '[VALUE$="z" i]',
    "[*|value*=ab]",
    "[|value~=ab]",
    '[val/* a comment */ue^="a"]',
    '[\\76 alue^="a"]',
    '[v\\61lue^="a"]',
    '[v\\00061 lue|="a"]',
    '#form >> css=[value^="a"]',
    'div:has(input[value^="a"])',
    '//input[starts-with(@value, "a")]',
    'xpath=//input[starts-with(@*, "a")]',
    "(//input)[@*='a']",
    "#form >> xpath=.//input[attribute::*[1]='a']",
    "//*[name(@*[3])='value']",
    "_react=Field[props.value ^= 'a']",
    "#form >> _vue=field[value='a']",
  ])("%s", (selector) => {
    expect(asksForValue(selector)).toBe(true);
  });

  it.each(["#pw", '[name="value"]', '[data-value="3"]', "[value-now]", ".value", "text=value", "//button[text()='Go on']", '[aria-label="Your value"]', '[name=pw][type="password"]'])(
    "not %s",
    (selector) => {
      expect(asksForValue(selector)).toBe(false);
    },
  );
});

describe("refuseReadingOut", () => {
  const page = (...marked: Array<number | Error>): Page =>
    ({ frames: () => marked.map((n) => ({ locator: () => ({ count: async () => (n instanceof Error ? Promise.reject(n) : n) }) })) }) as unknown as Page;

  it("refuses such a selector while a frame of the page has a filled field", async () => {
    await expect(refuseReadingOut(page(0, 1), [undefined, "#a", '[value^="a"]'])).rejects.toThrow(/cannot ask for the value of a field.*\n.*another way/);
    await expect(refuseReadingOut(page(new Error("gone"), 1), ['[value^="a"]'])).rejects.toThrow();
  });

  it("lets it through when there is none, and any other selector always", async () => {
    await expect(refuseReadingOut(page(0, new Error("gone")), ['[value^="a"]'])).resolves.toBeUndefined();
    await expect(refuseReadingOut(page(1), ["#pw", undefined])).resolves.toBeUndefined();
  });
});
