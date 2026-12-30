/**
 * Checks the verdict the calling AI sends on its walk, and turns the walk
 * and the verdict into the result an audit by a model has.
 *
 * An issue is taken only with a recorded step that has a screenshot, every
 * dimension is scored or said to be undecidable, and what PixelCheck can
 * tell from the steps itself is not left to the AI. A verdict that fails any
 * of this changes nothing: every problem is named, and it can be sent again.
 * What these checks cannot see is a wrong reading of a page that was looked
 * at, so the report says who judged.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { clipText } from "../error-text.js";
import { AnswerError, checkedAnswer, type AnswerPlace } from "../judgement/answer.js";
import { RESULT_SCHEMA_VERSION, type DimensionNotScored } from "../result-schema.js";
import { isPlainObject } from "../schema-problems.js";
import { ProjectConfigSchema, type AuditRun, type DimensionScore, type Issue, type ScenarioRunResult, type StepResult } from "../types.js";
import { uniqueIssues } from "../unique-issues.js";
import { overallScore, runSummary, unitStatus } from "../unit-result.js";
import { redactUrl } from "../url-redaction.js";
import { MIN_STEPS, PAGE_LOADS, verdictFormat } from "./brief.js";
import { auditDir, type AuditTool, type CallerAudit } from "./store.js";

export interface CheckedVerdict {
  scores: DimensionScore[];
  not_scored: DimensionNotScored[];
  /** Each with the step it was seen at. */
  issues: Array<Issue & { step_id: string }>;
  criteria_met: string[];
  criteria_missed: string[];
  /** The same with their words, and the reason the verdict gives. */
  criteria: Array<{ description: string; met: boolean; reason?: string }>;
  /** Where PixelCheck decided otherwise than the verdict. */
  overruled: string[];
}

const placeFor = (tool: AuditTool): AnswerPlace => ({
  tool,
  field: "verdict",
  id: "audit_id",
  refused: "The verdict was not used, and no report was written.",
});

const list = (value: unknown): Array<Record<string, unknown>> => (Array.isArray(value) ? value.filter(isPlainObject) : []);

function scoreProblems(audit: CallerAudit, verdict: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const seen = new Set<unknown>();
  for (const [i, entry] of list(verdict.scores).entries()) {
    const { dimension, score, cannot_tell } = entry;
    if (!audit.dimensions.some((d) => d === dimension)) continue;
    if (seen.has(dimension)) problems.push(`\`scores[${i}]\` scores \`${dimension}\` a second time.`);
    seen.add(dimension);
    if (cannot_tell === true && score !== undefined) problems.push(`\`scores[${i}]\` has a score and cannot_tell: give one or the other.`);
    if (cannot_tell !== true && score === undefined) {
      problems.push(`\`scores[${i}]\`: \`${dimension}\` needs a score from 0 to 10, or cannot_tell: true when the walk did not show it.`);
    }
  }
  const left = audit.dimensions.filter((d) => !seen.has(d));
  if (left.length > 0) problems.push(`\`scores\` has no entry for ${left.map((d) => `\`${d}\``).join(", ")}.`);
  return problems;
}

/** Which issues have no picture to go with them. */
function issueProblems(audit: CallerAudit, verdict: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const withPicture = audit.steps.filter((s) => s.screenshot !== undefined).map((s) => s.id);
  for (const [i, { step }] of list(verdict.issues).entries()) {
    // A missing one is named by the format.
    if (typeof step !== "string" || withPicture.includes(step)) continue;
    const known = audit.steps.some((s) => s.id === step);
    problems.push(
      known
        ? `\`issues[${i}].step\`: ${step} has no screenshot, so it shows nothing. Name another step, or look again and name that one.`
        : `\`issues[${i}].step\`: there is no step ${JSON.stringify(step.slice(0, 40))}. The steps with a screenshot are ${withPicture.join(", ") || "none"}.`,
    );
  }
  return problems;
}

function criteriaProblems(audit: CallerAudit, verdict: Record<string, unknown>): string[] {
  const problems: string[] = [];
  const seen = new Set<unknown>();
  for (const [i, { id }] of list(verdict.criteria).entries()) {
    if (seen.has(id)) problems.push(`\`criteria[${i}]\` answers ${JSON.stringify(id)} a second time.`);
    seen.add(id);
  }
  const left = audit.criteria.filter((c) => c.decided_by === "you" && !seen.has(c.id));
  if (left.length > 0) problems.push(`\`criteria\` has no entry for ${left.map((c) => `\`${c.id}\``).join(", ")}.`);
  return problems;
}

/** `verdict`, once nothing is wrong with it. Throws an `AnswerError` that names every problem. */
export function checkVerdict(audit: CallerAudit, verdict: unknown): CheckedVerdict {
  const place = placeFor(audit.tool);
  const seen = audit.steps.filter((s) => s.screenshot !== undefined).length;
  if (seen < MIN_STEPS) {
    throw new AnswerError(place, [
      `The walk has ${seen} ${seen === 1 ? "step" : "steps"} with a screenshot, and a verdict needs at least ${MIN_STEPS}. Go at least through the main path first.`,
    ]);
  }
  const given = checkedAnswer(place, verdict, verdictFormat(audit), (v) => [
    ...scoreProblems(audit, v),
    ...issueProblems(audit, v),
    ...criteriaProblems(audit, v),
  ]);

  const scores = list(given.scores);
  const met = new Set<string>();
  const overruled: string[] = [];
  for (const { id, met: said } of list(given.criteria)) if (said === true) met.add(id as string);
  if (audit.criteria.some((c) => c.id === PAGE_LOADS.id)) {
    const failed = audit.steps.filter((s) => s.page_errors > 0);
    const said = list(given.criteria).find((c) => c.id === PAGE_LOADS.id)?.met;
    if (failed.length > 0) met.delete(PAGE_LOADS.id);
    else met.add(PAGE_LOADS.id);
    if (said !== undefined && said !== (failed.length === 0)) {
      overruled.push(
        failed.length > 0
          ? `${PAGE_LOADS.id}: the verdict says met, but scripts of the page failed at ${failed.map((s) => s.id).join(", ")}. PixelCheck decides this one, so it is reported as missed.`
          : `${PAGE_LOADS.id}: the verdict says missed, but no script error was recorded at any step. PixelCheck decides this one, so it is reported as met.`,
      );
    }
  }
  return {
    // In the brief's order.
    scores: audit.dimensions.flatMap((dimension) => {
      const s = scores.find((e) => e.dimension === dimension && e.cannot_tell !== true);
      return s ? [{ dimension, score: s.score as number, justification: s.reason as string }] : [];
    }),
    not_scored: scores.filter((e) => e.cannot_tell === true).map((e) => ({ dimension: e.dimension as string, reason: e.reason as string })),
    issues: uniqueIssues(
      list(given.issues).map((i) => ({
        severity: i.severity as Issue["severity"],
        step_id: i.step as string,
        ...(i.dimension !== undefined ? { dimension: i.dimension as string } : {}),
        description: i.description as string,
        recommendation: i.recommendation as string,
      })),
    ) as CheckedVerdict["issues"],
    criteria_met: audit.criteria.filter((c) => met.has(c.id)).map((c) => c.id),
    criteria_missed: audit.criteria.filter((c) => !met.has(c.id)).map((c) => c.id),
    criteria: audit.criteria.map(({ id, description, decided_by }) => {
      const reason = decided_by === "you" ? list(given.criteria).find((c) => c.id === id)?.reason : undefined;
      return { description, met: met.has(id), ...(typeof reason === "string" ? { reason } : {}) };
    }),
    overruled,
  };
}

/** Copy the screenshots of the walk into the report's folder. Returns each step's file. */
export async function copyEvidence(audit: CallerAudit, runDir: string): Promise<Map<string, string>> {
  const dir = path.join(runDir, "steps");
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const files = new Map<string, string>();
  for (const { id, screenshot } of audit.steps) {
    if (screenshot === undefined) continue;
    const file = path.join(dir, screenshot);
    await fs.promises.copyFile(path.join(auditDir(audit.id), screenshot), file, fs.constants.COPYFILE_FICLONE);
    files.set(id, file);
  }
  return files;
}

/** What an exploration is called in lists. Its report has the whole goal. */
export const exploreName = (goal: string): string => `MCP explore: ${clipText(goal, 40)}`;

/** The walk and its verdict as the result every audit has. `pictures` holds the file of each step's screenshot. */
export function auditRunOf(
  audit: CallerAudit,
  verdict: CheckedVerdict,
  run: { runId: string; pictures: ReadonlyMap<string, string>; now?: Date },
): AuditRun {
  const { runId, pictures, now = new Date() } = run;
  const explore = audit.tool === "explore_url";
  const url = redactUrl(audit.url);
  const steps: StepResult[] = audit.steps.map((s) => ({
    step_id: s.id,
    step_type: s.tool === "act" ? "act" : "screenshot",
    // A call that went wrong is often the walk's doing, such as a selector
    // that matched nothing. What is the site's fault is an issue.
    status: s.status === "ok" ? "pass" : "warn",
    duration_ms: s.duration_ms,
    ...(pictures.has(s.id) ? { screenshot: pictures.get(s.id)!, screenshot_sha256: s.screenshot_sha256! } : {}),
    output: { did: s.did, url: s.url, title: s.title, failed_requests: s.failed_requests, ...(s.page_problem ? { page_problem: s.page_problem } : {}) },
    ...(s.error !== undefined ? { error: s.error } : {}),
    console_errors: s.console_errors,
    retries_used: 0,
  }));
  const issues: Issue[] = verdict.issues.map((i) => ({ ...i, screenshot: pictures.get(i.step_id) }));
  const timing = {
    started_at: audit.created_at,
    finished_at: now.toISOString(),
    duration_ms: Math.max(0, now.getTime() - Date.parse(audit.created_at)),
  };
  const all = verdict.criteria_missed.length === 0;
  const result: ScenarioRunResult = {
    scenario_id: explore ? "mcp-explore" : "mcp-audit",
    scenario_name: explore ? exploreName(audit.goal) : `MCP audit: ${url}`,
    persona_id: audit.persona.id,
    persona_display_name: audit.persona.display_name,
    ...timing,
    status: unitStatus(issues, steps, explore ? verdict.criteria_missed : []),
    fingerprint_id: "session",
    steps,
    scores: verdict.scores,
    overall_score: overallScore(verdict.scores),
    issues,
    artifacts: {},
    cost_usd: 0,
    agent_summary: {
      mode: "autonomous",
      plan_count: 0,
      total_actions: steps.length,
      criteria_met: verdict.criteria_met,
      criteria_missed: verdict.criteria_missed,
      convergence_reason: all ? "goal_met" : steps.length >= audit.max_steps ? "max_actions" : "no_progress",
    },
    ...(verdict.not_scored.length > 0 ? { not_scored: verdict.not_scored } : {}),
  };
  return {
    schema_version: RESULT_SCHEMA_VERSION,
    run_id: runId,
    project_name: explore ? "mcp-explore" : "mcp",
    base_url: url,
    ...timing,
    results: [result],
    summary: runSummary([result], 1, 0),
    config: ProjectConfigSchema.parse({ project_name: explore ? "mcp-explore" : "mcp", base_url: url }),
    judged_by: "caller",
  };
}
