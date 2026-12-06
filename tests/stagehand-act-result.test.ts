import { describe, it, expect } from "vitest";
import { stagehandActFailure } from "../src/core/stagehand-act-result.js";

describe("stagehandActFailure", () => {
  it("returns undefined for a successful result and for non-results", () => {
    expect(stagehandActFailure({ success: true, message: "ok", actions: [] })).toBeUndefined();
    expect(stagehandActFailure({ ok: true })).toBeUndefined();
    expect(stagehandActFailure(undefined)).toBeUndefined();
    expect(stagehandActFailure("done")).toBeUndefined();
  });

  it("explains success:false with Stagehand's message and the actions that ran", () => {
    const msg = stagehandActFailure({
      success: false,
      message: "Failed to click.",
      actionDescription: "click the button",
      actions: [
        { selector: "xpath=/html/body/button[1]", description: "button", method: "click" },
        { selector: "xpath=/html/body/input", description: "", method: "fill", arguments: ["hunter2"] },
      ],
    });
    expect(msg).toBe(
      "Stagehand could not perform the action: Failed to click. 2 action(s) ran before it stopped: click xpath=/html/body/button[1]; fill xpath=/html/body/input.",
    );
  });

  it("never includes action arguments, which can be typed secrets", () => {
    const msg = stagehandActFailure({
      success: false,
      message: "stopped",
      actions: [{ selector: "#pw", description: "", method: "fill", arguments: ["s3cr3t-value"] }],
    });
    expect(msg).not.toContain("s3cr3t-value");
  });

  it("handles a missing message and no actions", () => {
    expect(stagehandActFailure({ success: false })).toBe(
      "Stagehand could not perform the action: no reason given. Stagehand reported no actions run.",
    );
  });
});
