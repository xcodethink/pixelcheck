/**
 * The trends dashboard and the report's trend section are built from
 * history.db, a file other programs can write. SQLite keeps text in a
 * numeric column as text, so every value from it is escaped, and a value
 * that should be a number is shown only when it is one.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadHistory, saveAuditToHistory, type HistoryEntry } from "../src/core/history.js";
import { computeSummary, renderTrendsHtml, writeTrendsDashboard } from "../src/core/reporter-trends.js";
import type { AuditRun } from "../src/core/types.js";

const MARKUP = "<img src=x onerror=alert(1)>";

const NUMBER_COLUMNS = [
  "duration_ms",
  "total_cost_usd",
  "total_units",
  "pass_count",
  "warn_count",
  "fail_count",
  "total_issues",
  "critical_issues",
  "overall_score",
] as const;
const TEXT_COLUMNS = ["tag", "project_name", "started_at"] as const;

const NUMBER_FIELDS = [
  "durationMs",
  "totalCostUsd",
  "totalUnits",
  "passCount",
  "warnCount",
  "failCount",
  "totalIssues",
  "criticalIssues",
  "overallScore",
] as const satisfies readonly (keyof HistoryEntry)[];

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "trends-untrusted-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run(id: string, startedAt: string): AuditRun {
  return {
    run_id: id,
    project_name: "demo-shop",
    base_url: "https://shop.example",
    started_at: startedAt,
    finished_at: startedAt,
    duration_ms: 1000,
    results: [
      {
        persona_id: "p",
        scenario_id: "s",
        status: "pass",
        scores: [{ dimension: "completion", score: 8, comment: "" }],
        issues: [],
        steps: [],
      },
    ],
    summary: {
      total: 1,
      pass: 1,
      pass_with_issues: 0,
      fail: 0,
      error: 0,
      total_issues: 2,
      critical_issues: 0,
      total_cost_usd: 0.25,
    },
  } as unknown as AuditRun;
}

/** Two saved runs, the later one changed by `sql`. */
function historyWith(sql: string, ...values: unknown[]): void {
  saveAuditToHistory(run("20260501_120000_a", "2026-05-01T12:00:00.000Z"), dir);
  saveAuditToHistory(run("20260502_120000_b", "2026-05-02T12:00:00.000Z"), dir);
  const db = new Database(path.join(dir, "history.db"));
  try {
    db.prepare(sql).run(...values);
  } finally {
    db.close();
  }
}

function dashboard(): string {
  return fs.readFileSync(writeTrendsDashboard(dir), "utf-8");
}

function entry(over: Partial<Record<keyof HistoryEntry, unknown>> = {}): HistoryEntry {
  return {
    id: "20260501_120000_smoke",
    tag: "manual",
    projectName: "demo-shop",
    startedAt: "2026-05-01T12:00:00.000Z",
    durationMs: 1000,
    totalCostUsd: 0.25,
    totalUnits: 1,
    passCount: 1,
    warnCount: 0,
    failCount: 0,
    totalIssues: 2,
    criticalIssues: 0,
    overallScore: 8,
    dimensionAverages: { completion: 8 },
    ...over,
  } as HistoryEntry;
}

describe("markup in history.db", () => {
  it.each([...NUMBER_COLUMNS, ...TEXT_COLUMNS])("is never markup in the dashboard when it is in %s", (column) => {
    historyWith(`UPDATE audit_runs SET ${column} = ? WHERE id LIKE '20260502%'`, MARKUP);
    expect(dashboard()).not.toContain("<img");
  });

  it("is shown as text where the value is text", () => {
    historyWith("UPDATE audit_runs SET started_at = ?, tag = ? WHERE id LIKE '20260502%'", MARKUP, MARKUP);
    const html = dashboard();
    // The start of the window in the header, the row's date and its tag.
    expect(html.split("&lt;img src=x onerror=alert(1)&gt;").length - 1).toBeGreaterThanOrEqual(3);
  });

  it("is never markup when it names a dimension", () => {
    historyWith("UPDATE dimension_scores SET dimension = ?", MARKUP);
    const html = dashboard();
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("does not reach a caller as a number", () => {
    historyWith("UPDATE audit_runs SET pass_count = ?, total_cost_usd = ?", MARKUP, MARKUP);
    for (const e of loadHistory(dir)) {
      expect(e.passCount).toBeNaN();
      expect(e.totalCostUsd).toBeNaN();
      expect(e.totalIssues).toBe(2);
    }
  });
});

describe("a value that should be a number and is not", () => {
  it.each(NUMBER_FIELDS)("does not break the page or appear in it, for %s", (field) => {
    for (const bad of [MARKUP, "7", null, undefined, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
      const html = renderTrendsHtml([entry({ [field]: bad }), entry()]);
      expect(html).not.toContain("<img");
      expect(html).not.toMatch(/NaN|Infinity|undefined|\[object/);
    }
  });

  it("is a dash in the table, not a zero", () => {
    const html = renderTrendsHtml([entry({ passCount: MARKUP, totalCostUsd: MARKUP })]);
    const cells = [...html.matchAll(/<td>(.*?)<\/td>/g)].map((m) => m[1]);
    // date, run, score, pass, warn, fail, issues, critical, cost, tag
    expect(cells[3]).toBe("\u2014");
    expect(cells[8]).toBe("\u2014");
    expect(cells[6]).toBe("2");
  });

  it("is left out of the totals instead of being joined to them", () => {
    const s = computeSummary([
      entry({ totalIssues: "3", totalCostUsd: "1", criticalIssues: MARKUP, overallScore: "9" }),
      entry(),
    ]);
    expect(s.totalIssues).toBe(2);
    expect(s.totalCostUsd).toBe(0.25);
    expect(s.totalCriticalIssues).toBe(0);
    expect(s.meanLast7).toBe(8);
    expect(s.latestScore).toBe(8);
  });
});
