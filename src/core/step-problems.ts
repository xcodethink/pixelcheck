/**
 * The steps that kept a unit from passing, for the reports: an issue is what
 * a review found, and a check that failed or an action that timed out leaves
 * none. Every report says these in the words given here.
 */
import { stripVTControlCharacters } from "node:util";
import { isPlainObject } from "./schema-problems.js";
import { buildRedactPatterns, redactDeep } from "./secrets.js";
import type { AuditRun, DimensionScore, ScenarioRunResult, StepResult } from "./types.js";
import type { DiffResult } from "./visual-diff.js";

export interface StepProblem {
  step_id: string;
  step_type: string;
  status: "fail" | "warn";
  reason: string;
  /** `Step "prices" (assert_dom): <reason>`: one line, which may quote the page. */
  text: string;
}

const MAX_REASON = 300;

/** The steps of a unit that failed or ended with a warning, except those whose issue already says why. */
export function stepProblems(unit: Pick<ScenarioRunResult, "steps" | "issues">): StepProblem[] {
  const problems: StepProblem[] = [];
  // `explain` reads files, and one from elsewhere may leave the steps out.
  for (const step of unit.steps ?? []) {
    if (step.status !== "fail" && step.status !== "warn") continue;
    if (!step.error && unit.issues.some((i) => i.step_id === step.step_id)) continue;
    const reason = oneLine(stepReason(step) ?? "no reason was recorded");
    problems.push({ step_id: step.step_id, step_type: step.step_type, status: step.status, reason, text: `Step "${step.step_id}" (${step.step_type}): ${reason}` });
  }
  return problems;
}

/** The steps of a run that did not pass, one redacted line each, ten at most, for the terminal. */
export function failedStepLines(audit: AuditRun): string[] {
  const { results } = redactDeep(audit, buildRedactPatterns(audit.redact_patterns ?? []));
  const lines = results.flatMap((r) => stepProblems(r).map((p) => `[${p.status.toUpperCase()}] ${r.scenario_id} × ${r.persona_id}: ${p.text}`));
  return lines.length > 10 ? [...lines.slice(0, 10), `and ${lines.length - 10} more, listed in the report`] : lines;
}

/** Why a step did not pass: its error, or what its output says. */
export function stepReason(step: StepResult): string | undefined {
  if (step.error || step.status === "pass" || step.status === "skip") return step.error;
  const output = isPlainObject(step.output) ? step.output : {};
  if (typeof output.error === "string") return output.error;
  const diff = output.diff as DiffResult | undefined;
  if (diff?.regression) return `its picture differs from the baseline${diff.diffPixels === undefined ? "" : ` by ${diff.diffPixels} pixels`}`;
  const scores = Array.isArray(output.scores) ? (output.scores as DimensionScore[]) : [];
  if (scores.length === 0) return undefined;
  const lowest = scores.reduce((a, b) => (b.score < a.score ? b : a));
  return `its lowest score is ${lowest.score.toFixed(1)} / 10 (${lowest.dimension})`;
}

/** Without terminal colours, line breaks and the call log the browser adds. */
function oneLine(text: string): string {
  const line = stripVTControlCharacters(text).split("\nCall log:")[0]!.replace(/[\s\p{Cc}]+/gu, " ").trim();
  return line.length > MAX_REASON ? `${line.slice(0, MAX_REASON)}…` : line;
}
