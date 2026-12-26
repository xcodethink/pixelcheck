/**
 * The two questions a failed natural-language step asks before another way
 * is tried: does the error prove nothing was done, and is clicking the
 * author's element what the instruction asks for. Both are allow-lists:
 * whatever they do not know is taken as "no", which costs a failed step and
 * never a repeated action or a false pass.
 */
import { describe, expect, it } from "vitest";

import { ActMaybeAppliedError, clickVerb, provesNothingDone } from "../src/core/act-fallback.js";
import { CallCancelledError } from "../src/core/call-scope.js";

describe("provesNothingDone", () => {
  it.each([
    // Texts of the component's own errors.
    "Could not find an element for the given xPath(s): xpath=/html/body/button[2]",
    'XPath "/html/body/a" does not resolve in the current page or frames',
    "Element not visible (no box model): xpath=/html/body/button",
    "Error Clicking Element with selector: xpath=/html/body/a Reason: Element not visible (no box model): xpath=/html/body/a",
    "You seem to be calling `act()` on a page in an uninitialized `Stagehand` object. Ensure you are running `await stagehand.init()`",
    "act handler not initialized",
    "Stagehand not installed. Run `pixelcheck install agent`, then try again.",
    "element not found",
    "Element is not visible",
    "no element matched",
  ])("yes: %s", (message) => {
    expect(provesNothingDone(new Error(message))).toBe(true);
  });

  it.each([
    "act() timed out after 30000ms",
    "Timeout 5000ms exceeded.\nCall log:\n  - waiting for locator('#a') to be visible\n  - element is not visible",
    "CDP connection closed: transport closed",
    "Target page, context or browser has been closed",
    "Execution context was destroyed, most likely because of a navigation",
    "Element not found: the frame was detached",
    "No Page found for target closed before CDP response (sessionId=1, targetId=2)",
    "529 overloaded_error",
    "invalid_request_error: stand-in refuses",
    "something unheard of",
    "",
  ])("no: %s", (message) => {
    expect(provesNothingDone(new Error(message))).toBe(false);
  });

  it("no for something that is not an error", () => {
    expect(provesNothingDone(undefined)).toBe(false);
    expect(provesNothingDone({ message: "element not found" })).toBe(false);
  });

  it("no for a cancelled call, whatever its reason says", () => {
    expect(provesNothingDone(new CallCancelledError("element not found"))).toBe(false);
  });
});

describe("ActMaybeAppliedError", () => {
  it("starts with its code, says what to do next and keeps the cause", () => {
    const cause = new Error("act() timed out after 30000ms");
    const err = new ActMaybeAppliedError(cause);
    expect(err.code).toBe("timeout_maybe_applied");
    expect(err.message).toBe(
      "timeout_maybe_applied: the action may already have taken effect, so it was not tried another way. " +
        "Look at the page before doing it again. Cause: act() timed out after 30000ms",
    );
    expect(err.cause).toBe(cause);
  });
});

describe("clickVerb", () => {
  it.each([
    ["Click Save", "click"],
    ["  tap the menu icon", "tap"],
    ["Press the Continue button", "press"],
    ["OPEN the cart", "open"],
    ["Choose the Pro plan", "choose"],
    ["Check the terms box", "check"],
    ["Click the Terms and Conditions link", "click"],
    ['Click "Search and rescue"', "click"],
  ])("%s", (instruction, verb) => {
    expect(clickVerb(instruction)).toBe(verb);
  });

  it.each([
    "Type hello into the name box",
    "Fill in the form",
    "Scroll to the footer",
    "Select Canada",
    "Clicking is not what this says",
    // The page and the scenario may be in any language.
    "Nhấn nút Lưu",
    "Cliquez sur Enregistrer",
    "",
    // A key, not a button.
    "Press Enter",
    "press the Tab key",
    "Press Ctrl+S",
    "Press Page Down",
    // A click is only the first half.
    "Click the name box and type hello",
    "Open the menu, then click Log out",
    "Tap the search icon; enter shoes",
    "Click the name box and then write hello",
  ])("not a click: %s", (instruction) => {
    expect(clickVerb(instruction)).toBeUndefined();
  });
});
