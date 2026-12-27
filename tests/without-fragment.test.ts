/** An address without the place on the page it names. */
import { describe, expect, it } from "vitest";

import { withoutFragment } from "../src/core/without-fragment.js";

describe("withoutFragment", () => {
  it.each([
    ["https://example.com/a?b=1#c", "https://example.com/a?b=1"],
    ["https://example.com/#a#b", "https://example.com/"],
    ["https://example.com/#a\nb", "https://example.com/"],
    ["https://example.com/", "https://example.com/"],
    ["#top", ""],
    ["", ""],
  ])("%j", (url, shown) => {
    expect(withoutFragment(url)).toBe(shown);
  });

  // `/#.*$/` starts again at each `#` when a line break follows them.
  it("reads an address once, however many of them it has", () => {
    expect(withoutFragment("#".repeat(200_000) + "\n")).toBe("");
  });
});
