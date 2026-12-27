/**
 * The audit history as a table for other tools: CSV for a spreadsheet, JSON
 * for a script. One row per run, oldest first.
 */

import type { HistoryEntry } from "./history.js";
import { CALLER_TAG } from "./run-dir.js";
import { isRunScored, judgedBy } from "./unit-score.js";

export const EXPORT_FORMATS = ["csv", "json"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** One run. The counts and the cost are of the whole run, so they are left out for one persona. */
interface ExportedRun {
  run_id: string;
  started_at: string;
  project: string;
  persona?: string;
  tag: string | null;
  /** The scores of the two are not comparable. Null when no AI scored the run. */
  judged_by: "caller" | "model" | null;
  /** Null when nothing in the run was scored. */
  score: number | null;
  passed?: number | null;
  passed_with_issues?: number | null;
  failed?: number | null;
  issues?: number | null;
  critical_issues?: number | null;
  cost_usd?: number | null;
  duration_ms?: number | null;
  dimension_scores: Record<string, number>;
}

/** `entries` (newest first, as `loadHistory` gives them) as text in `format`; `persona` when they were loaded for one. */
export function exportTrends(entries: readonly HistoryEntry[], format: ExportFormat, persona?: string): string {
  const runs = [...entries].reverse().map((entry) => exportedRun(entry, persona));
  return format === "json" ? `${JSON.stringify({ runs }, null, 2)}\n` : csv(runs, persona !== undefined);
}

function exportedRun(entry: HistoryEntry, persona: string | undefined): ExportedRun {
  return {
    run_id: entry.id,
    started_at: entry.startedAt,
    project: entry.projectName,
    ...(persona === undefined ? {} : { persona }),
    tag: entry.tag,
    judged_by: judgedBy(entry.tag === CALLER_TAG, Object.keys(entry.dimensionAverages), entry.totalCostUsd),
    score: isRunScored(entry) ? rounded(entry.overallScore) : null,
    ...(persona === undefined
      ? {
          passed: rounded(entry.passCount),
          passed_with_issues: rounded(entry.warnCount),
          failed: rounded(entry.failCount),
          issues: rounded(entry.totalIssues),
          critical_issues: rounded(entry.criticalIssues),
          cost_usd: rounded(entry.totalCostUsd),
          duration_ms: rounded(entry.durationMs),
        }
      : {}),
    dimension_scores: entry.dimensionAverages,
  };
}

/** Null for what a damaged history has in place of a number. */
function rounded(value: number): number | null {
  return Number.isFinite(value) ? Math.round(value * 10_000) / 10_000 : null;
}

const RUN_COLUMNS = ["passed", "passed_with_issues", "failed", "issues", "critical_issues", "cost_usd", "duration_ms"] as const;

function csv(runs: readonly ExportedRun[], onePersona: boolean): string {
  const columns = [
    "run_id", "started_at", "project", ...(onePersona ? ["persona" as const] : []), "tag", "judged_by", "score",
    ...(onePersona ? [] : RUN_COLUMNS),
  ] as const;
  const dimensions = [...new Set(runs.flatMap((run) => Object.keys(run.dimension_scores)))].sort();
  const lines = [
    [...columns, ...dimensions.map((d) => `score_${d}`)],
    ...runs.map((run) => [...columns.map((c) => run[c]), ...dimensions.map((d) => run.dimension_scores[d])]),
  ].map((cells) => cells.map(csvCell).join(","));
  const text = `${lines.join("\r\n")}\r\n`;
  // Excel reads a file without this mark in the system's own code page.
  return /[^\0-\x7f]/.test(text) ? `\ufeff${text}` : text;
}

/**
 * One cell. A spreadsheet runs text that starts with `=`, `+`, `-` or `@` as
 * a formula, also after white space, so such text gets an apostrophe in
 * front. Numbers stay numbers.
 */
function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  const safe = /^[\s\0]*[=+\-@\uff1d\uff0b\uff0d\uff20]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) || safe !== safe.trim() ? `"${safe.replaceAll('"', '""')}"` : safe;
}
