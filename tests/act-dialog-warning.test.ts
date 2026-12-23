import { describe, it, expect } from "vitest";

import { dialogWarning } from "../src/core/primitives/act.js";

describe("dialogWarning", () => {
  it("says nothing when there were no dialogs", () => {
    expect(dialogWarning(new Map())).toBeUndefined();
    expect(dialogWarning(new Map([["confirm", 0]]))).toBeUndefined();
  });

  it("says what dismissing each kind means", () => {
    expect(dialogWarning(new Map([["confirm", 1]]))).toBe(
      "The page opened a confirm() dialog; PixelCheck dismissed it, which the page takes as Cancel.",
    );
    expect(dialogWarning(new Map([["prompt", 1]]))).toBe(
      "The page opened a prompt() dialog; PixelCheck dismissed it, which the page takes as Cancel with nothing entered.",
    );
    expect(dialogWarning(new Map([["alert", 1]]))).toBe("The page opened an alert() dialog; PixelCheck closed it.");
    expect(dialogWarning(new Map([["beforeunload", 1]]))).toBe(
      "The page asked before leaving (a beforeunload dialog); PixelCheck accepted it, so the browser left the page.",
    );
  });

  it("counts several of a kind", () => {
    expect(dialogWarning(new Map([["confirm", 3]]))).toBe(
      "The page opened 3 confirm() dialogs; PixelCheck dismissed them, which the page takes as Cancel.",
    );
    expect(dialogWarning(new Map([["beforeunload", 2]]))).toBe(
      "The page asked before leaving (2 beforeunload dialogs); PixelCheck accepted them, so the browser left the page.",
    );
  });

  it("keeps the order the kinds came in", () => {
    expect(
      dialogWarning(
        new Map([
          ["alert", 2],
          ["confirm", 1],
        ]),
      ),
    ).toBe(
      "The page opened 2 alert() dialogs; PixelCheck closed them. " +
        "The page opened a confirm() dialog; PixelCheck dismissed it, which the page takes as Cancel.",
    );
  });

  it("words the dialogs a page opened while it loaded", () => {
    expect(dialogWarning(new Map([["alert", 1], ["confirm", 1]]), { whileLoading: true })).toBe(
      "While the page loaded, it opened an alert() dialog; PixelCheck closed it. " +
        "While the page loaded, it opened a confirm() dialog; PixelCheck dismissed it, which the page takes as Cancel.",
    );
  });

  it("names a kind it does not know", () => {
    expect(dialogWarning(new Map([["other", 1]]))).toBe("The page opened an other() dialog; PixelCheck dismissed it.");
  });
});
