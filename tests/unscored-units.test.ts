import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  averageUnitScore,
  isRunScored,
  isUnitScored,
  NOT_SCORED_TEXT,
} from "../src/core/unit-score.js";
import { diffRuns, loadHistory, saveAuditToHistory, type HistoryEntry } from "../src/core/history.js";
import { computeSummary } from "../src/core/reporter-trends.js";
import { computeOverallScore, renderPdfHtml } from "../src/core/reporter-pdf.js";
import { renderDiffHtml, renderDiffMarkdown, renderDiffText } from "../src/core/reporter-diff.js";
import { writeHtmlReport, writeMarkdownSummary } from "../src/core/reporter.js";
import { renderJunitXml, renderSarif } from "../src/core/ci-reporters.js";
import { ProjectConfigSchema, type AuditRun, type ScenarioRunResult } from "../src/core/types.js";

/**
 * A unit that was not scored is not a unit that scored 0.
 *
 * A functional scenario with no visual review, or a unit whose review
 * failed, has `scores: []` and `overall_score: 0`. Every average used to
 * count that 0: one scored unit at 8.0 next to one unscored unit made the
 * run 4.0, the history and trends showed 4.0, and `--min-score 7` failed
 * the build. Reports printed "0.0 / 10" for a page nothing had scored.
 */

const config = ProjectConfigSchema.parse({ project_name: "p", base_url: "https://example.com" });

function unit(id: string, score: number | null, overrides: Partial<ScenarioRunResult> = {}): ScenarioRunResult {
  const now = "2026-12-01T00:00:00.000Z";
  return {
    scenario_id: id,
    scenario_name: `Scenario ${id}`,
    persona_id: "p",
    persona_display_name: "Desktop",
    started_at: now,
    finished_at: now,
    duration_ms: 1000,
    status: "pass",
    fingerprint_id: "fp",
    steps: [],
    scores: score === null ? [] : [{ dimension: "visual_polish", score, justification: "j" }],
    overall_score: score ?? 0,
    issues: [],
    artifacts: {},
    cost_usd: 0,
    ...overrides,
  } as ScenarioRunResult;
}

function audit(runId: string, startedAt: string, results: ScenarioRunResult[]): AuditRun {
  return {
    run_id: runId,
    project_name: "p",
    base_url: "https://example.com",
    started_at: startedAt,
    finished_at: startedAt,
    duration_ms: 1000,
    results,
    summary: {
      total: results.length,
      pass: results.length,
      pass_with_issues: 0,
      fail: 0,
      total_cost_usd: 0,
      total_issues: results.reduce((n, r) => n + r.issues.length, 0),
      critical_issues: 0,
    },
    config,
  } as AuditRun;
}

function entry(id: string, score: number | null): HistoryEntry {
  return {
    id,
    tag: null,
    projectName: "p",
    startedAt: `2026-12-${id.padStart(2, "0")}T00:00:00Z`,
    durationMs: 1000,
    totalCostUsd: 0,
    totalUnits: 1,
    passCount: 1,
    warnCount: 0,
    failCount: 0,
    totalIssues: 0,
    criticalIssues: 0,
    overallScore: score ?? 0,
    dimensionAverages: score === null ? {} : { visual_polish: score },
  };
}

describe("unit-score helpers", () => {
  it("tells a scored unit from an unscored one by its score list, not its 0", () => {
    expect(isUnitScored(unit("a", 0))).toBe(true);
    expect(isUnitScored(unit("a", null))).toBe(false);
  });

  it("averages only the scored units and says how many there were", () => {
    expect(averageUnitScore([unit("a", 8), unit("b", null), unit("c", 6)])).toEqual({
      average: 7,
      scored: 2,
      total: 3,
    });
    expect(averageUnitScore([unit("a", null)])).toEqual({ average: null, scored: 0, total: 1 });
    expect(averageUnitScore([])).toEqual({ average: null, scored: 0, total: 0 });
  });

  it("tells a run that scored 0 from a run with no scored unit", () => {
    expect(isRunScored(entry("1", 0))).toBe(true);
    expect(isRunScored(entry("1", null))).toBe(false);
  });
});

describe("history leaves unscored units out of a run's score", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "unscored-history-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("stores the average of the scored units", () => {
    saveAuditToHistory(audit("r1", "2026-12-01T00:00:00Z", [unit("a", 8), unit("b", null)]), dir);
    const [row] = loadHistory(dir);
    expect(row!.overallScore).toBe(8);
    expect(isRunScored(row!)).toBe(true);
  });

  it("stores a run with no scored unit as not scored", () => {
    saveAuditToHistory(audit("r1", "2026-12-01T00:00:00Z", [unit("a", null)]), dir);
    const [row] = loadHistory(dir);
    expect(isRunScored(row!)).toBe(false);
  });

  it("gives no score change between a scored run and an unscored one", () => {
    saveAuditToHistory(audit("old", "2026-12-01T00:00:00Z", [unit("a", 8)]), dir);
    saveAuditToHistory(audit("new", "2026-12-02T00:00:00Z", [unit("a", null)]), dir);
    const diff = diffRuns(dir, "old", "new");
    expect(diff!.scoreDelta).toBe(0);
    expect(renderDiffMarkdown(diff!)).toContain(NOT_SCORED_TEXT);
    expect(renderDiffText(diff!)).toMatch(/Overall Score: 8\.0 -> Not scored\n/);
  });

  it("does not mark the score as unchanged when one run was not scored", () => {
    saveAuditToHistory(audit("old", "2026-12-01T00:00:00Z", [unit("a", 8)]), dir);
    saveAuditToHistory(audit("new", "2026-12-02T00:00:00Z", [unit("a", null)]), dir);
    const diff = diffRuns(dir, "old", "new")!;
    const scoreRow = renderDiffMarkdown(diff).split("\n").find((l) => l.startsWith("| Overall score"))!;
    expect(scoreRow).toBe("| Overall score | 8.0 | Not scored | Not scored |");
    const htmlRow = renderDiffHtml(diff).split("\n").find((l) => l.includes("Overall score"))!;
    expect(htmlRow).not.toContain("delta flat");
    expect(htmlRow.match(/Not scored/g)).toHaveLength(2);
  });

  it("HTML trend: counts every run and keeps unscored runs' places on the x axis", () => {
    const reports = path.join(dir, "reports");
    const runDir = path.join(dir, "run");
    fs.mkdirSync(runDir, { recursive: true });
    saveAuditToHistory(audit("r1", "2026-12-01T00:00:00Z", [unit("a", 2)]), reports);
    saveAuditToHistory(audit("r2", "2026-12-02T00:00:00Z", [unit("a", null)]), reports);
    const latest = audit("r3", "2026-12-03T00:00:00Z", [unit("a", 6)]);
    saveAuditToHistory(latest, reports);
    const html = fs.readFileSync(writeHtmlReport(latest, runDir, reports), "utf-8");
    expect(html).toContain("Quality Trend (Last 3 Runs)");
    expect(html).toContain("1 of 3 runs was not scored and is not plotted.");
    // The chart box is a fixed 200px with overflow hidden, so the note sits
    // after it, where it cannot be cut off.
    const chart = html.match(/<div class="trend-chart">[\s\S]*?<\/svg><\/div>/)?.[0] ?? "";
    expect(chart).not.toBe("");
    expect(chart).not.toContain("not plotted");
    // Oldest run at the left edge, newest at the right edge; the gap is the unscored run.
    const xs = [...html.matchAll(/<circle cx="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(xs).toEqual([30, 570]);
  });
});

describe("trends summary uses scored runs only", () => {
  it("takes the latest score, means and change from scored runs", () => {
    const s = computeSummary([entry("1", 6), entry("2", 8), entry("3", null)]);
    expect(s.latestScore).toBe(8);
    expect(s.meanLast7).toBe(7);
    expect(s.scoreDeltaVsFirst).toBe(2);
  });

  it("has no mean and no change when no run was scored", () => {
    const s = computeSummary([entry("1", null), entry("2", null)]);
    expect(s.meanLast7).toBeNull();
    expect(s.meanLast30).toBeNull();
    expect(s.scoreDeltaVsFirst).toBeNull();
  });
});

describe("reports show an unscored unit as not scored", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "unscored-report-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("PDF: averages the scored units and labels the unscored one", () => {
    const run = audit("r1", "2026-12-01T00:00:00Z", [unit("a", 8), unit("b", null)]);
    expect(computeOverallScore(run)).toBe(8);
    const html = renderPdfHtml(run);
    expect(html).toContain(`${NOT_SCORED_TEXT}  ·`);
    expect(html).not.toContain("0.0 / 10");
  });

  it("PDF: shows the cover score as not scored when nothing was", () => {
    const html = renderPdfHtml(audit("r1", "2026-12-01T00:00:00Z", [unit("a", null)]));
    expect(html).toMatch(/class="score-number"[^>]*>Not scored</);
  });

  it("Markdown summary", () => {
    const file = writeMarkdownSummary(audit("r1", "2026-12-01T00:00:00Z", [unit("a", null)]), dir);
    const md = fs.readFileSync(file, "utf8");
    expect(md).toContain(`- Score: **${NOT_SCORED_TEXT}**`);
    expect(md).not.toContain("0.0 / 10");
  });

  it("JUnit and SARIF", () => {
    const issue = { severity: "medium" as const, description: "d", recommendation: "r" };
    const run = audit("r1", "2026-12-01T00:00:00Z", [
      unit("a", null, { status: "pass_with_issues", issues: [issue] }),
    ]);
    const xml = renderJunitXml(run);
    expect(xml).toContain(`Overall score: ${NOT_SCORED_TEXT}`);
    expect(xml).not.toContain("0.0 / 10");
    const sarif = renderSarif(run);
    const props = sarif.runs[0]!.results[0]!.properties as Record<string, unknown>;
    expect(props).not.toHaveProperty("overall_score");
  });
});
