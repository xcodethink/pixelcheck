/**
 * `pixelcheck trends` as a table (`--format csv`, `--format json`) and for one
 * persona (`--persona`).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { listHistoryPersonas, loadHistory, saveAuditToHistory, type HistoryEntry } from "../src/core/history.js";
import { renderTrendsHtml } from "../src/core/reporter-trends.js";
import { exportTrends } from "../src/core/trends-export.js";
import type { AuditRun } from "../src/core/types.js";

const entry = (over: Partial<HistoryEntry> = {}): HistoryEntry => ({
  id: "run-1", tag: "nightly", projectName: "shop", startedAt: "2026-05-01T12:00:00.000Z", durationMs: 30_000, totalCostUsd: 0.12,
  totalUnits: 4, passCount: 3, warnCount: 0, failCount: 1, totalIssues: 5, criticalIssues: 1, overallScore: 7.123456,
  dimensionAverages: { completion: 8, visual_polish: 6.2 }, ...over,
});

/** The cells of a CSV text, as a spreadsheet reads them. */
function cells(csv: string): string[][] {
  const rows: string[][] = [[""]];
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const row = rows.at(-1)!;
    const c = csv[i]!;
    if (quoted && c === '"' && csv[i + 1] === '"') row[row.length - 1] += csv[++i]!;
    else if (c === '"') quoted = !quoted;
    else if (!quoted && c === ",") row.push("");
    else if (!quoted && c === "\r" && csv[i + 1] === "\n") { i++; rows.push([""]); }
    else row[row.length - 1] += c;
  }
  expect(rows.pop()).toEqual([""]);
  return rows;
}

describe("the history as a table", () => {
  it("has a row for each run, oldest first, and a column for each dimension any run was scored on", () => {
    const csv = exportTrends([entry({ id: "run-2", dimensionAverages: { trust: 9 } }), entry()], "csv");
    expect(cells(csv)).toEqual([
      ["run_id", "started_at", "project", "tag", "judged_by", "score", "passed", "passed_with_issues", "failed", "issues", "critical_issues", "cost_usd", "duration_ms", "score_completion", "score_trust", "score_visual_polish"],
      ["run-1", "2026-05-01T12:00:00.000Z", "shop", "nightly", "model", "7.1235", "3", "0", "1", "5", "1", "0.12", "30000", "8", "", "6.2"],
      ["run-2", "2026-05-01T12:00:00.000Z", "shop", "nightly", "model", "7.1235", "3", "0", "1", "5", "1", "0.12", "30000", "", "9", ""],
    ]);
  });

  it("does not let text become a formula, or break out of its cell", () => {
    const formulas = ["=1+1", "+1", "-1+cmd|' /C calc'!A0", "@SUM(A1)", "  =1", "\t=1", "\r\n=1", "\0=1", "\uff1d1"];
    for (const text of formulas) {
      const [, row] = cells(exportTrends([entry({ projectName: text, tag: text, dimensionAverages: { [text]: 5 } })], "csv"));
      expect([row![2], row![3]], JSON.stringify(text)).toEqual([`'${text}`, `'${text}`]);
    }
    for (const text of ['a "quoted", name', "two\nlines", "two\r\nlines", " spaces ", "plain", "1-2", "a=b"]) {
      expect(cells(exportTrends([entry({ projectName: text })], "csv"))[1]![2], JSON.stringify(text)).toBe(text);
    }
  });

  it("keeps negative numbers numbers", () => {
    expect(cells(exportTrends([entry({ totalCostUsd: -0.5 })], "csv"))[1]![11]).toBe("-0.5");
  });

  it("is marked as UTF-8 for Excel only when it has to be", () => {
    expect(exportTrends([entry()], "csv")).toMatch(/^run_id/);
    expect(exportTrends([entry({ projectName: "café" })], "csv")).toMatch(/^\ufeffrun_id/);
  });

  it("has no score for a run that was not scored, and nothing for a number the history does not have", () => {
    const unscored = entry({ overallScore: 0, dimensionAverages: {}, totalCostUsd: Number.NaN });
    const [, row] = cells(exportTrends([unscored], "csv"));
    expect([row![5], row![11]]).toEqual(["", ""]);
    expect(JSON.parse(exportTrends([unscored], "json")).runs[0]).toMatchObject({ score: null, cost_usd: null, dimension_scores: {} });
  });

  it("says which runs the calling AI judged", () => {
    const { runs } = JSON.parse(exportTrends([entry({ tag: "caller" }), entry({ tag: null })], "json"));
    expect(runs.map((r: { judged_by: string }) => r.judged_by)).toEqual(["model", "caller"]);
  });

  it("names no judge for a run that no model and no AI scored", () => {
    const byRules = { dimensionAverages: { accessibility: 9 }, totalCostUsd: 0 };
    const history = [entry({ dimensionAverages: {} }), entry(byRules), entry({ ...byRules, totalCostUsd: 0.02 }), entry({ ...byRules, tag: "caller" })];
    const { runs } = JSON.parse(exportTrends(history, "json"));
    expect(runs.map((r: { judged_by: string | null }) => r.judged_by)).toEqual(["caller", "model", null, null]);
    expect(cells(exportTrends(history, "csv")).map((row) => row[4])).toEqual(["judged_by", "caller", "model", "", ""]);
  });

  it("is only a header, or an empty list, without runs", () => {
    expect(cells(exportTrends([], "csv"))).toHaveLength(1);
    expect(JSON.parse(exportTrends([], "json"))).toEqual({ runs: [] });
  });
});

/** Two personas; what the runs scored each on each scenario, by dimension. */
function savedRun(day: number, project: string, scores: Record<string, Array<Record<string, number>>>): AuditRun {
  const results = Object.entries(scores).flatMap(([persona_id, units]) =>
    units.map((unit, i) => ({
      scenario_id: `s${i}`, scenario_name: "S", persona_id, persona_display_name: persona_id, started_at: "", finished_at: "", duration_ms: 1,
      status: "pass", fingerprint_id: "f", steps: [], issues: [], cost_usd: 0,
      scores: Object.entries(unit).map(([dimension, score]) => ({ dimension, score, justification: "j" })),
      overall_score: Object.values(unit).reduce((a, b) => a + b, 0) / Object.keys(unit).length,
    })),
  );
  return {
    run_id: `2026-05-0${day}_120000_t`, project_name: project, base_url: "https://shop.example", started_at: `2026-05-0${day}T12:00:00.000Z`,
    finished_at: `2026-05-0${day}T12:01:00.000Z`, duration_ms: 60_000, results,
    summary: { total: results.length, pass: results.length, pass_with_issues: 0, fail: 0, total_issues: 3, critical_issues: 0, total_cost_usd: 0.5 },
  } as unknown as AuditRun;
}

describe("one persona", () => {
  let dir: string;
  const cli = (...args: string[]) => {
    const tsx = createRequire(import.meta.url).resolve("tsx/cli");
    const r = spawnSync(process.execPath, [tsx, path.resolve("src/cli.ts"), "trends", ...args], { cwd: dir, encoding: "utf-8", env: { ...process.env, PIXELCHECK_HOME: dir } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "trends-export-"));
    const reports = path.join(dir, "reports");
    // For ada in run 1: units of 4 (one dimension) and 8 (two): 6, where the mean of all her scores is 6.67.
    saveAuditToHistory(savedRun(1, "shop", { ada: [{ completion: 4 }, { completion: 7, trust: 9 }], bo: [{ completion: 1 }] }), reports);
    saveAuditToHistory(savedRun(2, "shop", { bo: [{ completion: 2 }] }), reports);
    saveAuditToHistory(savedRun(3, "shop", { ada: [{ completion: 9 }], bo: [{ completion: 3 }] }), reports);
    saveAuditToHistory(savedRun(4, "blog", { cy: [{ completion: 5 }] }), reports);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("has its own runs and scores, counted as a run's are: the mean of its units", () => {
    const reports = path.join(dir, "reports");
    const ada = loadHistory(reports, { persona: "ada" });
    expect(ada.map((r) => [r.id.slice(0, 10), r.overallScore])).toEqual([["2026-05-03", 9], ["2026-05-01", 6]]);
    expect(ada[1]!.dimensionAverages).toEqual({ completion: 5.5, trust: 9 });
    expect(loadHistory(reports, { persona: "ada", project: "blog" })).toEqual([]);
    expect(loadHistory(reports, { persona: "ada", limit: 1 })).toHaveLength(1);
    // Without a persona, as before: the mean over all.
    expect(loadHistory(reports, { project: "shop" }).map((r) => Number(r.overallScore.toFixed(2)))).toEqual([6, 2, 4.33]);
    expect(listHistoryPersonas(reports)).toEqual(["ada", "bo", "cy"]);
    expect(listHistoryPersonas(reports, "blog")).toEqual(["cy"]);
    expect(listHistoryPersonas(path.join(dir, "none"))).toEqual([]);
  });

  it("is a page of its scores, without what is counted for whole runs", () => {
    const entries = loadHistory(path.join(dir, "reports"), { persona: "ada" });
    const page = renderTrendsHtml(entries, "shop", "en", "ada<b>");
    expect(page).toContain("shop · ada&lt;b&gt;");
    expect(page).toContain("Runs that scored this persona");
    for (const run of ["Total cost", "Critical issues", "Cost over time", "Issues over time", "Pass / Warn / Fail", "<th>Fail</th>"]) expect(page).not.toContain(run);
    expect(page.match(/<h2>/g)).toHaveLength(2);
    expect(page.match(/<th>/g)).toHaveLength(4);
    expect(page.match(/<td>/g)).toHaveLength(8);
    expect(renderTrendsHtml(entries, "shop")).toContain("Cost over time");
  });

  it("is exported by the command, to standard output or a file", () => {
    const csv = cli("--format", "csv", "--project", "shop", "--persona", "ada");
    expect(csv).toMatchObject({ code: 0, err: "" });
    expect(cells(csv.out)).toEqual([
      ["run_id", "started_at", "project", "persona", "tag", "judged_by", "score", "score_completion", "score_trust"],
      ["2026-05-01_120000_t", "2026-05-01T12:00:00.000Z", "shop", "ada", "t", "model", "6", "5.5", "9"],
      ["2026-05-03_120000_t", "2026-05-03T12:00:00.000Z", "shop", "ada", "t", "model", "9", "9", ""],
    ]);

    const json = cli("--format", "json", "--output", "out/history.json");
    expect(json).toMatchObject({ code: 0 });
    expect(json.out).toContain("4 runs written to:");
    expect(JSON.parse(fs.readFileSync(path.join(dir, "out", "history.json"), "utf-8")).runs).toHaveLength(4);
  }, 30_000);

  it("writes the page for one persona, and refuses a persona, a format or a path that does not fit", () => {
    expect(cli("--persona", "ada", "--output", "ada.html")).toMatchObject({ code: 0 });
    expect(fs.readFileSync(path.join(dir, "ada.html"), "utf-8")).toContain("Runs that scored this persona");
    const unknown = cli("--persona", "eve", "--project", "shop");
    expect(unknown).toMatchObject({ code: 1, out: "" });
    expect(unknown.err).toContain('no run scored a persona "eve". Personas with scores: ada, bo.');
    expect(cli("--format", "xml").err).toContain('--format is html, csv or json, not "xml"');
    expect(cli("--format", "csv", "--dashboard", "x.html").err).toContain("--dashboard is for the HTML page");
    expect(fs.existsSync(path.join(dir, "x.html"))).toBe(false);
  }, 60_000);

  it("writes only rows to standard output when there is no history", () => {
    const none = cli("--format", "json", "--out", "nowhere");
    expect(none.code).toBe(0);
    expect(JSON.parse(none.out)).toEqual({ runs: [] });
    expect(none.err).toContain("No audit history found");
    expect(fs.existsSync(path.join(dir, "nowhere"))).toBe(false);
  }, 30_000);
});
