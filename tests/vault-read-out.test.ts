/** A selector that asks what is in a field is found, and refused while a password is in one. */
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";

import { _forgetKnownSecretsForTests, neverShow } from "../src/core/known-secrets.js";
import { asksForName, asksForValue, refuseReadingOut } from "../src/core/vault/read-out.js";

describe("a selector that can ask what is in a field", () => {
  it.each([
    '#pw[value^="a"]',
    "input[ value = 'x' ]",
    "[value]",
    '[VALUE$="z" i]',
    "[*|value*=ab]",
    "[|value~=ab]",
    '[val/* a comment */ue^="a"]',
    '[/* one */val/**/ue/* two */^="a"]',
    "[ *| value = 'a' ]",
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

describe("a comment in a selector", () => {
  it("that never ends is a part of it", () => {
    expect(asksForValue('a/*[value^="a"]')).toBe(true);
    expect(asksForValue('a/*/[value^="a"]')).toBe(true);
    expect(asksForValue('a/*[value^="a"]*/')).toBe(false);
  });

  // Looking for the end of each from its start takes the square of their number: 10 s and more here.
  it.each([
    ["starts of comments", "/* "],
    ["brackets", "["],
    ["spaces after a bracket", " ", "["],
  ])("is looked for once in very many %s", (_, part, before = "") => {
    expect(asksForValue(before + part.repeat(200_000))).toBe(false);
  });
});

describe("a selector that can ask for a name", () => {
  it.each(['role=row[name*="a"]', "role=checkbox[checked][name=/^a/]", 'internal:role=button[name="a"i]', '#form >> role=row [ name^="a" ]', 'div >> internal:has="role=row[name*=\\"a\\"]"'])("%s", (selector) => {
    expect(asksForName(selector)).toBe(true);
  });

  it.each(["role=button", "role=checkbox[checked]", '[role=button][name="go"]', '[name="role"]', "text=role"])("not %s", (selector) => {
    expect(asksForName(selector)).toBe(false);
  });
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

  it("refuses to go by a name only when a password is in one, or when the page does not say", async () => {
    const named = (snapshot: () => Promise<string>): Page => Object.assign(page(1), { ariaSnapshot: snapshot });
    neverShow("river-stone-9");
    try {
      const row = (text: string) => named(async () => `- row "${text}" [ref=e1]`);
      await expect(refuseReadingOut(row("Password river-stone-9"), ['role=button[name="Save"]'])).rejects.toThrow(/cannot ask/);
      await expect(refuseReadingOut(named(() => Promise.reject(new Error("gone"))), ['role=button[name="Save"]'])).rejects.toThrow(/cannot ask/);
      await expect(refuseReadingOut(row("Password"), ['role=button[name="Save"]'])).resolves.toBeUndefined();
    } finally {
      _forgetKnownSecretsForTests();
    }
  });
});
