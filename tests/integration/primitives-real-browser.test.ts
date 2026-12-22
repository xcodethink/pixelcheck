/**
 * The five MCP primitives (`see`, `act`, `extract`, `judge`, `compare`)
 * against real Chromium and the fixture site. No model is called: `extract`
 * gets a stubbed LLM, `judge` and `compare` a stubbed vision call.
 *
 * Why this file exists: each case used to sit in the default suite, at the
 * end of that primitive's unit-test file, behind "no Chromium, return early".
 * The default CI matrix installs no browser, so all five reported as passed
 * on every run without opening a page. They run here, in the integration
 * suite (`npm run test:integration`), where CI installs Chromium. With no
 * browser the primitive returns `status: "error"` and the case fails, which
 * is the point.
 *
 * The unit tests for each primitive stay in `tests/primitives/`.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chromium } from "playwright";

import { see, type SeeResult } from "../../src/core/primitives/see.js";
import { act, type ActOptions } from "../../src/core/primitives/act.js";
import {
  extract,
  type ExtractOptions,
  type StagehandOpenFn,
  type StagehandMetricsSnapshot,
} from "../../src/core/primitives/extract.js";
import { judge } from "../../src/core/primitives/judge.js";
import { compare } from "../../src/core/primitives/compare.js";
import { AESTHETIC_CRITERIA } from "../../src/core/critics/aesthetic.js";
import type { ConsoleError } from "../../src/core/types.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

let fixture: FixtureServer;
let workspace: string;

beforeAll(async () => {
  fixture = await startFixtureServer();
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "primitives-real-browser-"));
}, 60_000);

afterAll(async () => {
  await fixture?.close().catch(() => {});
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

function visionStub(text: string, costUsd: number) {
  return async () => ({
    text,
    inputTokens: 100,
    outputTokens: 200,
    costUsd,
  });
}

describe("see", () => {
  it("loads a real fixture page, captures DOM + screenshot, no critic note", async () => {
    const r: SeeResult = await see({
      url: `${fixture.url}/index.html`,
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 15000,
    });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe("ok");
    expect(r.url_final).toContain("index.html");
    expect(r.title).toBe("AV Fixture — Home");
    expect(r.dom).not.toBeNull();
    expect(r.dom!.interactive_count).toBeGreaterThan(0);
    // Real fixture has a "AV Fixture Site" h1 plus h2 cards.
    expect(r.dom!.headings.some((h) => h.includes("AV Fixture Site"))).toBe(true);
    expect(r.screenshot).not.toBeNull();
    expect(fs.statSync(r.screenshot!.path).size).toBeGreaterThan(100);
    expect(r.note).toBeNull();
    expect(r.cost_usd).toBe(0);
  }, 30_000);
});

describe("act", () => {
  it("runs a multi-step sequence on the fixture site (fill + screenshot + scroll)", async () => {
    const opts: ActOptions = {
      url: `${fixture.url}/index.html`,
      steps: [
        { type: "fill", selector: "#email", value: "user@example.com" },
        { type: "screenshot", label: "after-fill" },
        { type: "scroll", to_bottom: true },
      ],
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 15000,
    };
    const r = await act(opts);
    expect(r.status).toBe("ok");
    expect(r.engine).toBe("playwright");
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "ok", "ok"]);
    expect(r.steps[1]!.screenshot).toBeDefined();
    expect(fs.existsSync(r.steps[1]!.screenshot!.path)).toBe(true);
    expect(fs.statSync(r.steps[1]!.screenshot!.path).size).toBeGreaterThan(100);
    expect(r.dom).not.toBeNull();
    expect(r.dom!.interactive_count).toBeGreaterThan(0);
    expect(r.screenshot).not.toBeNull();
  }, 30_000);
});

describe("extract (stubbed LLM)", () => {
  /**
   * Minimal Stagehand-shaped open that uses real Chromium to load the
   * fixture page (so navigation, DOM summary and screenshot are real) but
   * stubs `extract()` so no LLM is ever called.
   */
  function realChromiumStubExtract(extracted: unknown): {
    open: StagehandOpenFn;
    /** Invocation count of the stubbed extract. */
    count: () => number;
  } {
    let calls = 0;
    let metrics: StagehandMetricsSnapshot = {
      extractPromptTokens: 0,
      extractCompletionTokens: 0,
    };
    const open: StagehandOpenFn = async (cfg) => {
      const browser = await chromium.launch({ headless: cfg.headless });
      const context = await browser.newContext({
        viewport: cfg.viewport,
        locale: cfg.locale,
        timezoneId: cfg.timezone,
        userAgent: cfg.userAgent,
      });
      const page = await context.newPage();
      const consoleErrors: ConsoleError[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          consoleErrors.push({
            type: "console",
            text: msg.text(),
            location: msg.location()?.url,
            timestamp: new Date().toISOString(),
          });
        }
      });
      await page.goto(cfg.url, {
        waitUntil:
          cfg.waitFor === "load" ||
          cfg.waitFor === "domcontentloaded" ||
          cfg.waitFor === "networkidle"
            ? cfg.waitFor
            : "domcontentloaded",
        timeout: cfg.timeoutMs,
      });
      return {
        page,
        context,
        consoleErrors,
        extract: async () => {
          calls++;
          metrics = {
            extractPromptTokens: metrics.extractPromptTokens + 800,
            extractCompletionTokens: metrics.extractCompletionTokens + 100,
          };
          return extracted;
        },
        readMetrics: () => ({ ...metrics }),
        close: async () => {
          try {
            await context.close();
          } catch {
            // ignore
          }
          try {
            await browser.close();
          } catch {
            // ignore
          }
        },
      };
    };
    return { open, count: () => calls };
  }

  it("loads the fixture page, runs the (stubbed) LLM extract, persists data.json + screenshot", async () => {
    const expected = { headline: "AV Fixture Site", links_count: 5 };
    const { open, count } = realChromiumStubExtract(expected);
    const opts: ExtractOptions = {
      url: `${fixture.url}/index.html`,
      schema: {
        type: "object",
        properties: {
          headline: { type: "string" },
          links_count: { type: "integer" },
        },
        required: ["headline", "links_count"],
      },
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 15000,
      _openStagehand: open,
    };
    const r = await extract(opts);
    expect(count()).toBe(1);
    expect(r.status).toBe("ok");
    expect(r.engine).toBe("stagehand");
    expect(r.title).toContain("AV Fixture");
    expect(r.data).toEqual(expected);
    expect(r.dom).not.toBeNull();
    expect(r.dom!.interactive_count).toBeGreaterThan(0);
    expect(r.screenshot).not.toBeNull();
    expect(fs.existsSync(r.screenshot!.path)).toBe(true);
    expect(fs.statSync(r.screenshot!.path).size).toBeGreaterThan(100);
    const dataPath = path.join(r.artifacts_dir, "data.json");
    expect(fs.existsSync(dataPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(dataPath, "utf8"))).toEqual(expected);
    // 800 in + 100 out tokens at sonnet pricing = 800*3 + 100*15 = 3900 micro-usd
    expect(r.cost_usd).toBeCloseTo(0.0039, 6);
  }, 30_000);
});

describe("judge (stubbed vision)", () => {
  it("loads a real fixture page, navigates via see, runs judge with stub vision", async () => {
    const mockJson = JSON.stringify({
      verdicts: AESTHETIC_CRITERIA.slice(0, 2).map((c) => ({
        criterion_id: c.id,
        score: 7,
        rationale: `${c.label} looks ok`,
        evidence: [],
      })),
      findings: [
        {
          severity: "low" as const,
          criterion_id: "visual_hierarchy",
          description: "Headline could be bolder.",
          location: "hero",
          recommendation: "Increase headline weight to 700.",
        },
      ],
      summary: "Solid first impression.",
    });

    const r = await judge({
      url: `${fixture.url}/index.html`,
      rubrics: ["aesthetic"],
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 15000,
      _callVision: visionStub(mockJson, 0.0042),
    });
    expect(r.status).toBe("ok");
    expect(r.url_final).toContain("index.html");
    expect(r.title).toBe("AV Fixture — Home");
    expect(r.dom).not.toBeNull();
    expect(r.dom!.interactive_count).toBeGreaterThan(0);
    expect(r.screenshot).not.toBeNull();
    expect(fs.statSync(r.screenshot!.path).size).toBeGreaterThan(100);
    expect(r.verdicts.length).toBe(2);
    expect(r.findings.length).toBe(1);
    expect(r.findings[0]!.criterion_id).toBe("visual_hierarchy");
    // The stub scores 2 of the criteria; the summary says which were left out.
    expect(r.summary).toMatch(/^Not scored: .+\. Solid first impression\.$/);
    expect(r.cost_usd).toBeCloseTo(0.0042, 5);
    // sidecar
    expect(fs.existsSync(path.join(r.artifacts_dir, "judge.json"))).toBe(true);
  }, 30_000);
});

describe("compare (stubbed vision)", () => {
  it("compares the same fixture URL twice (A=B), uses real captures end-to-end, returns tie", async () => {
    const synthMock = JSON.stringify({
      per_criterion: AESTHETIC_CRITERIA.slice(0, 2).map((c) => ({
        criterion_id: c.id,
        score_a: 7,
        score_b: 7,
        winner: "tie" as const,
        rationale: "Identical pages.",
      })),
      overall_winner: "tie",
      summary: "Both sides identical.",
    });

    const r = await compare({
      a: { url: `${fixture.url}/index.html` },
      b: { url: `${fixture.url}/index.html` },
      rubrics: ["aesthetic"],
      mode: "fast", // cheaper for integration; only 1 stub vision call total
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 15000,
      _callVision: visionStub(synthMock, 0.005),
    });
    expect(r.status).toBe("ok");
    expect(r.side_a.url_final).toContain("index.html");
    expect(r.side_b.url_final).toContain("index.html");
    expect(r.side_a.title).toBe("AV Fixture — Home");
    expect(r.side_b.title).toBe("AV Fixture — Home");
    expect(r.side_a.screenshot).not.toBeNull();
    expect(r.side_b.screenshot).not.toBeNull();
    expect(fs.statSync(r.side_a.screenshot!.path).size).toBeGreaterThan(100);
    expect(fs.statSync(r.side_b.screenshot!.path).size).toBeGreaterThan(100);
    expect(r.overall_winner).toBe("tie");
    expect(r.per_criterion.every((v) => v.winner === "tie")).toBe(true);
    expect(r.summary).toBe("Both sides identical.");
    expect(fs.existsSync(path.join(r.artifacts_dir, "compare.json"))).toBe(true);
    expect(r.cost_usd).toBeCloseTo(0.005, 5);
  }, 60_000);
});
