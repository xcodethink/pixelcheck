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

import { maskingSettled, screenshotMasked } from "../src/core/masked-screenshot.js";
import { takeMaskingTurn } from "../src/core/masking-turn.js";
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

  it("starts no second masking of the page until the first one's late values are back", async () => {
    let finish!: (pass: { redacted: number; unreachableFrames: number; restore: () => Promise<void> }) => void;
    redactSensitiveInputs.mockReturnValueOnce(new Promise((r) => (finish = r)));
    const page = fakePage();
    await expect(screenshotMasked(page as never, { type: "png" }, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);

    const second = vi.fn(async () => undefined);
    redactSensitiveInputs.mockResolvedValue({ redacted: 1, unreachableFrames: 0, restore: second });
    let putBack!: () => void;
    const late = vi.fn(() => new Promise<void>((r) => (putBack = r)));
    const next = screenshotMasked(page as never, { type: "png" }, 2_000);
    finish({ redacted: 1, unreachableFrames: 0, restore: late });
    await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
    expect(redactSensitiveInputs).toHaveBeenCalledTimes(1);
    expect(page.screenshot).not.toHaveBeenCalled();

    putBack();
    await expect(next).resolves.toEqual(Buffer.from([1, 2, 3]));
    expect(redactSensitiveInputs).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("takes no second screenshot of the page while the first one's values are still not back", async () => {
    redactSensitiveInputs.mockReturnValueOnce(new Promise(() => {}));
    const page = fakePage();
    await expect(screenshotMasked(page as never, { type: "png" }, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);
    await expect(screenshotMasked(page as never, { type: "png" }, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);
    await expect(maskingSettled(page as never, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);
    expect(redactSensitiveInputs).toHaveBeenCalledTimes(1);
    expect(page.screenshot).not.toHaveBeenCalled();
  });

  it("holds the next screenshot of the page until a slow put-back finishes", async () => {
    let putBack!: () => void;
    redactSensitiveInputs.mockResolvedValueOnce({
      redacted: 1,
      unreachableFrames: 0,
      restore: () => new Promise<void>((r) => (putBack = r)),
    });
    const page = fakePage();
    await expect(screenshotMasked(page as never, { type: "png" }, 50)).resolves.toEqual(Buffer.from([1, 2, 3]));

    redactSensitiveInputs.mockResolvedValue({ redacted: 0, unreachableFrames: 0, restore: async () => undefined });
    const next = screenshotMasked(page as never, { type: "png" }, 2_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(redactSensitiveInputs).toHaveBeenCalledTimes(1);
    putBack();
    await expect(next).resolves.toEqual(Buffer.from([1, 2, 3]));
    expect(redactSensitiveInputs).toHaveBeenCalledTimes(2);
  });

  it("masks a second screenshot of the page only once the first one's values are back", async () => {
    const putBack = vi.fn(async () => undefined);
    redactSensitiveInputs.mockResolvedValue({ redacted: 1, unreachableFrames: 0, restore: putBack });
    let firstShot!: (buf: Buffer<ArrayBuffer>) => void;
    const page = fakePage();
    page.screenshot.mockReturnValueOnce(new Promise<Buffer<ArrayBuffer>>((r) => (firstShot = r)));
    const first = screenshotMasked(page as never, { type: "png" }, 2_000);
    await vi.waitFor(() => expect(page.screenshot).toHaveBeenCalledTimes(1));
    const second = screenshotMasked(page as never, { type: "png" }, 2_000);
    await new Promise((r) => setTimeout(r, 30));
    // The second pass would leave the first one's masked fields alone, and
    // the first would put them back before the second's screenshot.
    expect(redactSensitiveInputs).toHaveBeenCalledTimes(1);
    firstShot(Buffer.from([9]));
    await expect(first).resolves.toEqual(Buffer.from([9]));
    await expect(second).resolves.toEqual(Buffer.from([1, 2, 3]));
    expect(redactSensitiveInputs).toHaveBeenCalledTimes(2);
    expect(putBack).toHaveBeenCalledTimes(2);
  });

  it("waits for another pass to let go of the page for turnLimitMs, which can be longer than the masking limit", async () => {
    redactSensitiveInputs.mockResolvedValue({ redacted: 1, unreachableFrames: 0, restore: async () => undefined });
    const page = fakePage();
    const release = await takeMaskingTurn(page as never);
    setTimeout(release, 150);
    // Within the masking limit alone, the page is not let go of in time.
    await expect(screenshotMasked(page as never, { type: "png" }, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);
    expect(page.screenshot).not.toHaveBeenCalled();
    // A longer wait for the page gets the screenshot once the pass lets go.
    await expect(screenshotMasked(page as never, { type: "png" }, 50, 2_000)).resolves.toEqual(Buffer.from([1, 2, 3]));
    expect(page.screenshot).toHaveBeenCalledTimes(1);
  });

  it("does not hold other pages", async () => {
    redactSensitiveInputs.mockReturnValueOnce(new Promise(() => {}));
    await expect(screenshotMasked(fakePage() as never, { type: "png" }, 50)).rejects.toBeInstanceOf(PageNotAnsweringError);
    redactSensitiveInputs.mockResolvedValue({ redacted: 0, unreachableFrames: 0, restore: async () => undefined });
    await expect(screenshotMasked(fakePage() as never, { type: "png" }, 50)).resolves.toEqual(Buffer.from([1, 2, 3]));
    await expect(maskingSettled(fakePage() as never, 50)).resolves.toBeUndefined();
  });

  it("does not mask with AUDIT_REDACT_INPUTS=0", async () => {
    vi.stubEnv("AUDIT_REDACT_INPUTS", "0");
    const page = fakePage();
    await screenshotMasked(page as never, { type: "png" });
    expect(redactSensitiveInputs).not.toHaveBeenCalled();
    expect(page.screenshot).toHaveBeenCalledTimes(1);
  });
});
