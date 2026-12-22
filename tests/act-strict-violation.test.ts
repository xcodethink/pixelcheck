/**
 * Which errors mean Playwright refused a strict click or fill because the
 * selector matched several elements.
 *
 * A step that gets this refusal runs on the first match and reports how
 * many there were. Any other error must be reported as it is. The call log
 * under an error's first line quotes the selector, so a selector that
 * contains the words "strict mode violation" must not turn a timeout into
 * a multi-match.
 */
import { describe, it, expect } from "vitest";

import { strictViolationCount } from "../src/core/primitives/act.js";

describe("strictViolationCount", () => {
  it("reads the number of elements from Playwright's refusal", () => {
    const err = new Error(
      "page.click: Error: strict mode violation: locator('.multi') resolved to 3 elements:\n" +
        "    1) <button>one</button> aka getByRole('button', { name: 'one' })\n" +
        "Call log:\n  - waiting for locator('.multi')",
    );
    expect(strictViolationCount(err)).toBe(3);
  });

  it("does not read a timeout whose call log quotes the phrase as a refusal", () => {
    const err = new Error(
      "page.click: Timeout 500ms exceeded.\nCall log:\n" +
        "  - waiting for locator('button[title=\"strict mode violation: x resolved to 2 elements\"]')",
    );
    expect(strictViolationCount(err)).toBeNull();
  });

  it("does not read other errors as a refusal", () => {
    expect(strictViolationCount(new Error("page.fill: Error: Element is not an <input>"))).toBeNull();
    expect(strictViolationCount("strict mode violation")).toBeNull();
  });
});
