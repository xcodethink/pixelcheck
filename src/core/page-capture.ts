/**
 * What the primitives (`see`, `act`, `extract`) report about the captures
 * they save, and the page geometry they measure.
 *
 * A capture's width and height come from the PNG header of the file that
 * was written, never from the viewport: a full-page capture is as tall as
 * the page, as wide as the page when it overflows sideways, and scaled by
 * the device pixel ratio. A caller that crops or places the image by the
 * reported size needs the size of the file it will open.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Page } from "playwright";

import { readPngSize } from "./image.js";
import { withinReadLimit } from "./page-read-limit.js";
import { screenshotMasked } from "./masked-screenshot.js";

export interface CaptureInfo {
  path: string;
  sha256: string;
  bytes?: number;
  /** Pixel width read from the PNG header; absent when the header is unreadable. */
  width?: number;
  /** Pixel height read from the PNG header; absent when the header is unreadable. */
  height?: number;
}

/** Mirrors `PageLayoutSchema` in result-schema.ts. */
export interface PageLayout {
  viewport_width: number;
  scroll_width: number;
  horizontal_overflow: boolean;
  viewport_screenshot?: CaptureInfo;
}

/** Describe a capture already in memory, with its size read from the bytes. */
export function describeCapture(buf: Buffer, filePath: string, sha256: string): CaptureInfo {
  const size = readPngSize(buf);
  const info: CaptureInfo = { path: filePath, sha256, bytes: buf.length };
  if (size && size.width > 0 && size.height > 0) {
    info.width = size.width;
    info.height = size.height;
  }
  return info;
}

/** Write a capture and its `.sha256` sidecar, and describe what was written. */
export function saveCapture(buf: Buffer, filePath: string): CaptureInfo {
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  fs.writeFileSync(filePath, buf);
  fs.writeFileSync(`${filePath}.sha256`, sha256 + "\n");
  return describeCapture(buf, filePath, sha256);
}

/**
 * Measure how wide the page is against the viewport. Returns undefined when
 * the page cannot be measured (closed, navigating, not answering within the
 * read limit, or a test stub that does not answer with two widths), so a
 * measuring failure never fails the call.
 */
export async function measureLayout(page: Page): Promise<PageLayout | undefined> {
  let raw: unknown;
  try {
    raw = await withinReadLimit(
      page.evaluate(() => ({
        layoutViewportWidth: window.innerWidth,
        layoutScrollWidth: document.documentElement.scrollWidth,
      })),
      "measuring its layout",
    );
  } catch {
    return undefined;
  }
  if (!raw || typeof raw !== "object") return undefined;
  const { layoutViewportWidth, layoutScrollWidth } = raw as Record<string, unknown>;
  if (typeof layoutViewportWidth !== "number" || typeof layoutScrollWidth !== "number") {
    return undefined;
  }
  if (!Number.isFinite(layoutViewportWidth) || !Number.isFinite(layoutScrollWidth)) {
    return undefined;
  }
  const viewportWidth = Math.round(layoutViewportWidth);
  const scrollWidth = Math.max(0, Math.round(layoutScrollWidth));
  if (viewportWidth <= 0) return undefined;
  return {
    viewport_width: viewportWidth,
    scroll_width: scrollWidth,
    horizontal_overflow: scrollWidth > viewportWidth,
  };
}

/** A file name in `dir` that no earlier capture of this call is using. */
function freeCapturePath(dir: string, stem: string): string {
  let candidate = path.join(dir, `${stem}.png`);
  for (let n = 2; fs.existsSync(candidate); n++) {
    candidate = path.join(dir, `${stem}-${n}.png`);
  }
  return candidate;
}

/**
 * Measure the page and, when it is wider than the viewport, point to a
 * capture of just the viewport: what a visitor sees before scrolling
 * sideways. A full-page capture of such a page is stretched to the full
 * scroll width, so one more viewport-only capture is taken; a viewport-only
 * main capture already is that view and is reused.
 */
export async function captureLayout(args: {
  page: Page;
  runDir: string;
  fullPage: boolean;
  mainCapture: CaptureInfo | null;
}): Promise<PageLayout | undefined> {
  const layout = await measureLayout(args.page);
  if (!layout || !layout.horizontal_overflow) return layout;
  if (!args.fullPage) {
    return args.mainCapture ? { ...layout, viewport_screenshot: args.mainCapture } : layout;
  }
  try {
    const buf = await screenshotMasked(args.page, { fullPage: false, type: "png" });
    const filePath = freeCapturePath(args.runDir, "screenshot-viewport");
    return { ...layout, viewport_screenshot: saveCapture(buf, filePath) };
  } catch {
    return layout;
  }
}
