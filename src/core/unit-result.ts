/**
 * How the results of an audit unit add up: its overall score, its status,
 * and the summary of a run. The same rules whoever scored, a model or the
 * AI that called PixelCheck.
 */
import type { AuditRun, DimensionScore, Issue, ScenarioRunResult, StepResult } from "./types.js";

/** The mean of the dimensions' scores; 0 for a unit that was not scored (see unit-score.ts). */
export function overallScore(scores: readonly DimensionScore[]): number {
  return scores.length ? scores.reduce((s, x) => s + x.score, 0) / scores.length : 0;
}

/**
 * A critical issue or a failed step fails the unit; any other issue, a step
 * with a warning, or a criterion in `missed` is a pass with issues.
 */
export function unitStatus(issues: readonly Issue[], steps: readonly StepResult[], missed: readonly string[] = []): ScenarioRunResult["status"] {
  if (issues.some((i) => i.severity === "critical") || steps.some((s) => s.status === "fail")) return "fail";
  return issues.length > 0 || missed.length > 0 || steps.some((s) => s.status === "warn") ? "pass_with_issues" : "pass";
}

/**
 * The counts of a run. `planned` is what was asked for, alongside what came
 * back.
 *
 * A unit skipped on budget, or dropped because its persona was missing,
 * returns without a result, so `total` is the executed count. A three-unit
 * matrix truncated after the first records `total: 1`, which is
 * indistinguishable from a one-unit matrix that ran to completion, and if
 * that unit passed, from a clean audit of all three.
 *
 * The CLI has printed the shortfall since it could compute it from the
 * matrix it holds. Nothing in the artefact carried it, so a CI job reading
 * audit.json rather than the terminal could not see it at all.
 */
export function runSummary(results: readonly ScenarioRunResult[], planned: number, totalCostUsd: number): AuditRun["summary"] {
  const having = (status: ScenarioRunResult["status"]): number => results.filter((r) => r.status === status).length;
  return {
    planned,
    total: results.length,
    pass: having("pass"),
    pass_with_issues: having("pass_with_issues"),
    fail: having("fail"),
    total_cost_usd: totalCostUsd,
    total_issues: results.reduce((s, r) => s + r.issues.length, 0),
    critical_issues: results.reduce((s, r) => s + r.issues.filter((i) => i.severity === "critical").length, 0),
  };
}
