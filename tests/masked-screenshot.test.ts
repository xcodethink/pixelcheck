/**
 * screenshotMasked on a page that does not answer.
 *
 * Masking runs a script in the page, which waits forever while the page
 * runs a script of its own. It now runs under the page read limit: no
 * screenshot is taken, the call fails with PageNotAnsweringError, and if
 * the masking finishes later the values are put back, so no step after it
 * types or submits the mask.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const redactSensitiveInputs = vi.hoisted(() => vi.fn());

vi.mock("../src/core/recorder.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/recorder.js")>("../src/core/recorder.js")),
  redactSensitiveInputs,
}));

import { screenshotMasked } from "../src/core/masked-screenshot.js";
import { PageNotAnsweringError } from "../src/core/page-read-limit.js";

afterEach(() => {
  redactSensitiveInputs.mockReset();
  vi.unstubAllEnvs();
});

const fakePage = () => ({ screenshot: vi.fn(async () => Buffer.from([1, 2, 3])) });

describe("screenshotMasked", () => {
  it("takes no screenshot when the page does not answer the masking, and puts the values back if it later does", async () => {
    let finish!: (pass: { redacted: number; unreachableFrames: number; restore: () => Promise<void> }) => void;
    redactSensitiveInputs.mockReturnValue(new Promise((r) => (finish = r)));
    const page = fakePage();
    await expect(screenshotMasked(page as never, { type: "png" }, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);
    expect(page.screenshot).not.toHaveBeenCalled();

    const restore = vi.fn(async () => undefined);
    finish({ redacted: 1, unreachableFrames: 0, restore });
    await vi.waitFor(() => expect(restore).toHaveBeenCalledTimes(1));
  });

  it("puts the values back after the screenshot, and after a failed one", async () => {
    const restore = vi.fn(async () => undefined);
    redactSensitiveInputs.mockResolvedValue({ redacted: 1, unreachableFrames: 0, restore });
    const page = fakePage();
    await screenshotMasked(page as never, { type: "png" });
    expect(restore).toHaveBeenCalledTimes(1);

    page.screenshot.mockRejectedValueOnce(new Error("page.screenshot: Timeout 30000ms exceeded."));
    await expect(screenshotMasked(page as never, { type: "png" })).rejects.toThrow("Timeout");
    expect(restore).toHaveBeenCalledTimes(2);
  });

  it("returns the screenshot when putting the values back does not answer", async () => {
    redactSensitiveInputs.mockResolvedValue({ redacted: 1, unreachableFrames: 0, restore: () => new Promise(() => {}) });
    const page = fakePage();
    await expect(screenshotMasked(page as never, { type: "png" }, 50)).resolves.toEqual(Buffer.from([1, 2, 3]));
  });

  it("does not mask with AUDIT_REDACT_INPUTS=0", async () => {
    vi.stubEnv("AUDIT_REDACT_INPUTS", "0");
    const page = fakePage();
    await screenshotMasked(page as never, { type: "png" });
    expect(redactSensitiveInputs).not.toHaveBeenCalled();
    expect(page.screenshot).toHaveBeenCalledTimes(1);
  });
});
