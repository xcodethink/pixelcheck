/**
 * Screenshots report the size of the image file, with real Chromium.
 *
 * A fixed corpus of six pages (tall, wider than the viewport, shorter than
 * the viewport, sticky header, wide table inside its own scroll box,
 * viewport-height sections) is captured at three viewports with and
 * without `full_page`: 36 captures through `see`. For every capture the
 * reported width and height must equal the PNG header of the file on disk,
 * and the layout signal must say whether the page itself is wider than the
 * viewport. `act` (final and step captures) and `extract` (stubbed model)
 * are checked on the same pages at the narrowest viewport.
 *
 * Before this change the reported size was the viewport, which is wrong
 * for every full-page capture of a page taller or wider than the viewport.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chromium } from "playwright";

import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { extract, type StagehandOpenFn } from "../../src/core/primitives/extract.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

const VIEWPORTS = [
  { width: 375, height: 812 },
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
] as const;

const PAGES = [
  { file: "tall.html", overflows: false },
  { file: "overflow-x.html", overflows: true },
  { file: "short.html", overflows: false },
  { file: "sticky.html", overflows: false },
  { file: "scroll-container.html", overflows: false },
  { file: "vh-sections.html", overflows: false },
] as const;

interface Reported {
  path: string;
  width?: number;
  height?: number;
}

/** Width and height from the PNG header of the file on disk. */
function fileSize(file: string): { width: number; height: number } {
  const head = fs.readFileSync(file).subarray(0, 24);
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

/** A line describing how a reported size differs from its file, or null. */
function mismatch(label: string, shot: Reported | null | undefined): string | null {
  if (!shot) return `${label}: no screenshot`;
  const actual = fileSize(shot.path);
  if (shot.width === actual.width && shot.height === actual.height) return null;
  return `${label}: reported ${shot.width}x${shot.height}, file is ${actual.width}x${actual.height}`;
}

let fixture: FixtureServer;
let workspace: string;

beforeAll(async () => {
  fixture = await startFixtureServer();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "screenshot-size-"));
}, 60_000);

afterAll(async () => {
  await fixture?.close().catch(() => {});
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("see: reported size equals the file, across the corpus", () => {
  it("36 captures: 6 pages x 3 viewports x full_page on/off, 0 mismatches", async () => {
    const problems: string[] = [];
    let captures = 0;
    for (const page of PAGES) {
      for (const viewport of VIEWPORTS) {
        for (const fullPage of [false, true]) {
          const label = `${page.file} ${viewport.width}x${viewport.height} full_page=${fullPage}`;
          const r = await see({
            url: `${fixture.url}/corpus/${page.file}`,
            artifactsRoot: workspace,
            viewport: { ...viewport },
            fullPage,
            includeConsole: false,
            waitFor: "load",
            timeoutMs: 15_000,
          });
          if (r.status !== "ok") {
            problems.push(`${label}: status ${r.status} (${r.error})`);
            continue;
          }
          captures++;
          const sizeProblem = mismatch(label, r.screenshot);
          if (sizeProblem) problems.push(sizeProblem);

          if (!r.layout) {
            problems.push(`${label}: no layout`);
            continue;
          }
          if (r.layout.viewport_width !== viewport.width) {
            problems.push(`${label}: layout viewport_width ${r.layout.viewport_width}`);
          }
          if (r.layout.horizontal_overflow !== page.overflows) {
            problems.push(
              `${label}: horizontal_overflow ${r.layout.horizontal_overflow} (scroll_width ${r.layout.scroll_width})`,
            );
          }
          const vshot = r.layout.viewport_screenshot;
          if (page.overflows) {
            const vProblem = mismatch(`${label} viewport_screenshot`, vshot);
            if (vProblem) problems.push(vProblem);
            else if (fileSize(vshot!.path).width !== viewport.width) {
              problems.push(`${label}: viewport capture is ${fileSize(vshot!.path).width} wide`);
            }
            if (!fullPage && vshot && vshot.path !== r.screenshot!.path) {
              problems.push(`${label}: took a second capture of the same viewport`);
            }
          } else if (vshot) {
            problems.push(`${label}: viewport_screenshot on a page that fits`);
          }
        }
      }
    }
    expect(problems).toEqual([]);
    expect(captures).toBe(36);
  }, 180_000);

  it("a full-page capture of a tall page is as tall as the page, and of a wide page as wide", async () => {
    const tall = await see({
      url: `${fixture.url}/corpus/tall.html`,
      artifactsRoot: workspace,
      viewport: { width: 375, height: 812 },
      fullPage: true,
      waitFor: "load",
      timeoutMs: 15_000,
    });
    expect(tall.screenshot).toMatchObject({ width: 375, height: 4000 });

    const wide = await see({
      url: `${fixture.url}/corpus/overflow-x.html`,
      artifactsRoot: workspace,
      viewport: { width: 375, height: 812 },
      fullPage: true,
      waitFor: "load",
      timeoutMs: 15_000,
    });
    // The 1600 px block plus a marker positioned past it: the capture is as
    // wide as the page's scroll width, which is at least the block.
    expect(wide.layout).toMatchObject({ viewport_width: 375, horizontal_overflow: true });
    expect(wide.layout!.scroll_width).toBeGreaterThanOrEqual(1600);
    expect(wide.screenshot!.width).toBe(wide.layout!.scroll_width);
    expect(wide.layout!.viewport_screenshot).toMatchObject({ width: 375, height: 812 });
  }, 60_000);
});

describe("act: final and step captures report the file size", () => {
  it("every corpus page at 375 wide, 0 mismatches", async () => {
    const problems: string[] = [];
    for (const page of PAGES) {
      const r = await act({
        url: `${fixture.url}/corpus/${page.file}`,
        steps: [
          { type: "screenshot", label: "whole", full_page: true },
          { type: "screenshot", label: "visible", full_page: false },
        ],
        artifactsRoot: workspace,
        viewport: { width: 375, height: 812 },
        includeConsole: false,
        waitFor: "load",
        timeoutMs: 15_000,
      });
      if (r.status !== "ok") {
        problems.push(`${page.file}: status ${r.status} (${r.error})`);
        continue;
      }
      for (const [label, shot] of [
        ["final", r.screenshot],
        ["step whole", r.steps[0]?.screenshot],
        ["step visible", r.steps[1]?.screenshot],
      ] as const) {
        const p = mismatch(`${page.file} ${label}`, shot);
        if (p) problems.push(p);
      }
      if (r.layout?.horizontal_overflow !== page.overflows) {
        problems.push(`${page.file}: horizontal_overflow ${r.layout?.horizontal_overflow}`);
      }
    }
    expect(problems).toEqual([]);
  }, 120_000);
});

describe("extract (stubbed model): the capture reports the file size", () => {
  /** Real Chromium for navigation and capture; `extract()` returns a fixed value. */
  const open: StagehandOpenFn = async (cfg) => {
    const browser = await chromium.launch({ headless: cfg.headless });
    try {
      const context = await browser.newContext({ viewport: cfg.viewport });
      const page = await context.newPage();
      await page.goto(cfg.url, { waitUntil: "load", timeout: cfg.timeoutMs });
      return {
        page,
        context,
        consoleErrors: [],
        extract: async () => ({ ok: true }),
        readMetrics: async () => ({ extractPromptTokens: 0, extractCompletionTokens: 0 }),
        close: async () => {
          await browser.close().catch(() => {});
        },
      };
    } catch (err) {
      await browser.close().catch(() => {});
      throw err;
    }
  };

  it.each([
    ["tall.html", false],
    ["overflow-x.html", true],
  ] as const)("%s at 375 wide", async (file, overflows) => {
    const r = await extract({
      url: `${fixture.url}/corpus/${file}`,
      schema: { type: "object", properties: { ok: { type: "boolean" } } },
      artifactsRoot: workspace,
      viewport: { width: 375, height: 812 },
      timeoutMs: 15_000,
      cache: false,
      _openStagehand: open,
    });
    expect(r.status).toBe("ok");
    expect(mismatch(file, r.screenshot)).toBeNull();
    expect(r.layout?.horizontal_overflow).toBe(overflows);
    if (overflows) expect(mismatch(`${file} viewport`, r.layout?.viewport_screenshot)).toBeNull();
  }, 60_000);
});
