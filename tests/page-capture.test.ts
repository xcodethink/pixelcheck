/**
 * Unit tests for src/core/page-capture.ts: a capture reports the size of
 * the file it wrote, and the page layout is measured without ever failing
 * the call that asked for it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";

import {
  captureLayout,
  describeCapture,
  measureLayout,
  saveCapture,
} from "../src/core/page-capture.js";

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

interface StubCalls {
  evaluate: number;
  screenshot: Array<{ fullPage?: boolean }>;
}

function stubPage(args: {
  measured?: unknown;
  measureError?: Error;
  viewportShot?: Buffer;
  screenshotError?: Error;
}): { page: Page; calls: StubCalls } {
  const calls: StubCalls = { evaluate: 0, screenshot: [] };
  const page = {
    evaluate: async () => {
      calls.evaluate++;
      if (args.measureError) throw args.measureError;
      return args.measured;
    },
    screenshot: async (o: { fullPage?: boolean }) => {
      calls.screenshot.push(o);
      if (args.screenshotError) throw args.screenshotError;
      return args.viewportShot ?? pngHeader(375, 812);
    },
  } as unknown as Page;
  return { page, calls };
}

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "page-capture-test-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("describeCapture / saveCapture", () => {
  it("reports the width and height from the PNG header, not a viewport", () => {
    const info = describeCapture(pngHeader(1600, 4000), "/x/shot.png", "abc");
    expect(info).toEqual({ path: "/x/shot.png", sha256: "abc", bytes: 33, width: 1600, height: 4000 });
  });

  it("leaves the size out when the header cannot be read", () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...new Array(40).fill(0)]);
    expect(describeCapture(jpeg, "/x/a.jpg", "h")).toEqual({ path: "/x/a.jpg", sha256: "h", bytes: 44 });
    expect(describeCapture(pngHeader(10, 10).subarray(0, 20), "/x/b.png", "h")).toEqual({
      path: "/x/b.png",
      sha256: "h",
      bytes: 20,
    });
    // A header that says 0 pixels is not a size the result contract accepts.
    expect(describeCapture(pngHeader(0, 812), "/x/c.png", "h").width).toBeUndefined();
  });

  it("writes the file and its .sha256 sidecar and describes what it wrote", () => {
    const buf = pngHeader(390, 2400);
    const file = path.join(dir, "screenshot.png");
    const info = saveCapture(buf, file);
    expect(fs.readFileSync(file).equals(buf)).toBe(true);
    expect(fs.readFileSync(`${file}.sha256`, "utf8")).toBe(`${info.sha256}\n`);
    expect(info.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(info).toMatchObject({ path: file, bytes: buf.length, width: 390, height: 2400 });
  });
});

describe("measureLayout", () => {
  it("flags a page wider than the viewport", async () => {
    const { page } = stubPage({ measured: { layoutViewportWidth: 375, layoutScrollWidth: 1600 } });
    expect(await measureLayout(page)).toEqual({
      viewport_width: 375,
      scroll_width: 1600,
      horizontal_overflow: true,
    });
  });

  it("does not flag a page exactly as wide as the viewport", async () => {
    const { page } = stubPage({ measured: { layoutViewportWidth: 1280, layoutScrollWidth: 1280 } });
    expect(await measureLayout(page)).toEqual({
      viewport_width: 1280,
      scroll_width: 1280,
      horizontal_overflow: false,
    });
  });

  it.each([
    ["the page throws", { measureError: new Error("Target closed") }],
    ["the answer is not an object", { measured: ["h1: Hi"] }],
    ["a width is missing", { measured: { layoutViewportWidth: 375 } }],
    ["a width is not finite", { measured: { layoutViewportWidth: 375, layoutScrollWidth: Number.NaN } }],
    ["the viewport is 0 wide", { measured: { layoutViewportWidth: 0, layoutScrollWidth: 0 } }],
  ])("returns undefined when %s", async (_label, args) => {
    const { page } = stubPage(args);
    expect(await measureLayout(page)).toBeUndefined();
  });
});

describe("captureLayout", () => {
  const main = { path: "/runs/screenshot.png", sha256: "m", bytes: 10, width: 375, height: 812 };

  it("takes no extra capture when the page fits", async () => {
    const { page, calls } = stubPage({ measured: { layoutViewportWidth: 375, layoutScrollWidth: 375 } });
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: main });
    expect(layout).toEqual({ viewport_width: 375, scroll_width: 375, horizontal_overflow: false });
    expect(calls.screenshot).toEqual([]);
  });

  it("adds a viewport-only capture when a full-page capture is stretched by overflow", async () => {
    const { page, calls } = stubPage({
      measured: { layoutViewportWidth: 375, layoutScrollWidth: 1600 },
      viewportShot: pngHeader(375, 812),
    });
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: main });
    expect(calls.screenshot).toEqual([{ fullPage: false, type: "png" }]);
    expect(layout?.horizontal_overflow).toBe(true);
    const shot = layout!.viewport_screenshot!;
    expect(shot.path).toBe(path.join(dir, "screenshot-viewport.png"));
    expect(fs.existsSync(shot.path)).toBe(true);
    expect(fs.existsSync(`${shot.path}.sha256`)).toBe(true);
    expect(shot).toMatchObject({ width: 375, height: 812 });
  });

  it("reuses a viewport-only main capture instead of taking another", async () => {
    const { page, calls } = stubPage({ measured: { layoutViewportWidth: 375, layoutScrollWidth: 1600 } });
    const layout = await captureLayout({ page, runDir: dir, fullPage: false, mainCapture: main });
    expect(calls.screenshot).toEqual([]);
    expect(layout?.viewport_screenshot).toEqual(main);
  });

  it("does not overwrite a capture already in the folder", async () => {
    fs.writeFileSync(path.join(dir, "screenshot-viewport.png"), "a step capture");
    const { page } = stubPage({ measured: { layoutViewportWidth: 375, layoutScrollWidth: 1600 } });
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: main });
    expect(layout!.viewport_screenshot!.path).toBe(path.join(dir, "screenshot-viewport-2.png"));
    expect(fs.readFileSync(path.join(dir, "screenshot-viewport.png"), "utf8")).toBe("a step capture");
  });

  it("keeps the measurement when the extra capture fails", async () => {
    const { page } = stubPage({
      measured: { layoutViewportWidth: 375, layoutScrollWidth: 1600 },
      screenshotError: new Error("Target closed"),
    });
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: main });
    expect(layout).toEqual({ viewport_width: 375, scroll_width: 1600, horizontal_overflow: true });
  });

  it("returns undefined, and takes no capture, when the page cannot be measured", async () => {
    const { page, calls } = stubPage({ measureError: new Error("Execution context was destroyed") });
    expect(await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: main })).toBeUndefined();
    expect(calls.screenshot).toEqual([]);
  });
});
