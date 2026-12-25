/**
 * Unit tests for the parts of src/core/page-capture.ts that keep a
 * result's screenshot and page reads in agreement:
 *
 * - `changedSinceCaptureStart` says whether the page moved, retitled or
 *   changed its content after the screenshot began, so the result can say
 *   it may still be loading; it never throws, and a page that does not
 *   answer is not taken as changed.
 * - `captureLayout` adds the viewport capture when the full-page capture is
 *   wider than the viewport at the page's pixel ratio, even when the scroll
 *   width says the page fits.
 *
 * The same behaviour in real Chromium is in
 * tests/integration/capture-consistency.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";

import { captureLayout, changedSinceCaptureStart, startCaptureWatch, type CaptureStart } from "../src/core/page-capture.js";
import { PAGE_READ_LIMIT_MS } from "../src/core/page-read-limit.js";

/** A handle whose in-page read answers `answer`, or fails with it. */
function handle(answer: { changes: number; title: string } | Error | "never") {
  const dispose = vi.fn(async () => {});
  const evaluate = vi.fn(async () => {
    if (answer === "never") return new Promise(() => {});
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { handle: { evaluate, dispose } as unknown as NonNullable<CaptureStart["changes"]>, dispose };
}

const pageAt = (url: string) => ({ url: () => url }) as unknown as Page;

describe("changedSinceCaptureStart", () => {
  const start = { url: "https://example.test/", title: "Orders" };

  it("is false when the address, the title and the content are as they were", async () => {
    const { handle: h, dispose } = handle({ changes: 0, title: "Orders" });
    expect(await changedSinceCaptureStart(pageAt(start.url), { ...start, changes: h })).toBe(false);
    expect(dispose).toHaveBeenCalled();
  });

  it.each([
    ["the content changed", { changes: 3, title: "Orders" }, start.url],
    ["the title changed", { changes: 0, title: "Orders (2)" }, start.url],
    ["the address changed", { changes: 0, title: "Orders" }, "https://example.test/?page=2"],
  ] as const)("is true when %s", async (_label, answer, url) => {
    const { handle: h } = handle(answer);
    expect(await changedSinceCaptureStart(pageAt(url), { ...start, changes: h })).toBe(true);
  });

  it("is true when the document it watched is gone", async () => {
    const { handle: h } = handle(new Error("Execution context was destroyed, most likely because of a navigation"));
    expect(await changedSinceCaptureStart(pageAt(start.url), { ...start, changes: h })).toBe(true);
  });

  it("compares only the address when no count could be started", async () => {
    expect(await changedSinceCaptureStart(pageAt(start.url), { ...start, changes: null })).toBe(false);
    expect(await changedSinceCaptureStart(pageAt("https://example.test/b"), { ...start, changes: null })).toBe(true);
  });

  it("is false, and returns, when the page does not answer", async () => {
    vi.useFakeTimers();
    try {
      const { handle: h } = handle("never");
      const pending = changedSinceCaptureStart(pageAt(start.url), { ...start, changes: h });
      await vi.advanceTimersByTimeAsync(PAGE_READ_LIMIT_MS + 1);
      expect(await pending).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startCaptureWatch", () => {
  it("starts no count on a page that cannot hold one, and does not throw", async () => {
    expect(await startCaptureWatch(pageAt("https://example.test/"), { url: "u", title: "t" })).toEqual({
      url: "u",
      title: "t",
      changes: null,
    });
    const failing = {
      evaluateHandle: async () => {
        throw new Error("Target page, context or browser has been closed");
      },
    } as unknown as Page;
    expect((await startCaptureWatch(failing, { url: "u", title: "t" })).changes).toBeNull();
  });
});

/** The first 33 bytes of a PNG: signature plus an IHDR chunk with the given size. */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

describe("captureLayout: a full-page capture wider than the viewport", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "capture-consistency-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A page that measures as given and answers a viewport capture. */
  function measured(m: Record<string, number>) {
    const shots: Array<{ fullPage?: boolean }> = [];
    const page = {
      evaluate: async () => m,
      screenshot: async (o: { fullPage?: boolean }) => {
        shots.push(o);
        return pngHeader(m.layoutViewportWidth! * (m.pixelRatio ?? 1), 812);
      },
    } as unknown as Page;
    return { page, shots };
  }
  const capture = (width: number) => ({ path: path.join(dir, "screenshot.png"), sha256: "m", bytes: 10, width, height: 4000 });

  it("adds a viewport capture although the scroll width fits", async () => {
    const { page, shots } = measured({ layoutViewportWidth: 375, layoutScrollWidth: 375, pixelRatio: 2 });
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: capture(1000) });
    expect(layout).toMatchObject({ viewport_width: 375, scroll_width: 375, horizontal_overflow: false });
    expect(shots).toEqual([{ fullPage: false, type: "png" }]);
    expect(layout!.viewport_screenshot).toMatchObject({ width: 750, height: 812 });
  });

  it.each([
    ["exactly the viewport at a pixel ratio of 2", { layoutViewportWidth: 375, layoutScrollWidth: 375, pixelRatio: 2 }, 750],
    ["the viewport at a pixel ratio of 2.625, rounded up", { layoutViewportWidth: 412, layoutScrollWidth: 412, pixelRatio: 2.625 }, 1082],
    ["the viewport, with no pixel ratio reported", { layoutViewportWidth: 1280, layoutScrollWidth: 1280 }, 1280],
  ] as const)("takes no extra capture when the full-page capture is %s", async (_label, m, width) => {
    const { page, shots } = measured(m);
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: capture(width) });
    expect(shots).toEqual([]);
    expect(layout?.viewport_screenshot).toBeUndefined();
  });
});
