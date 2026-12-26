/**
 * Checks an answer the calling AI sent back, before anything is scored.
 *
 * Every problem is named at once, in words that say what to change, and a
 * refused answer leaves the judgement as it was, so the AI can correct it
 * and send it again.
 */

import { compileSchema, isPlainObject, problemsWith, type Schema } from "../schema-problems.js";
import type { JudgeCriterionSpec, JudgeFinding, JudgeVerdict, NotScored } from "../result-schema.js";
import type { JudgementKind } from "./store.js";

/** More problems than this are counted, not listed. */
const PROBLEMS_LISTED = 20;

/** The argument a tool takes an answer in, and the one that says what it answers. */
export interface AnswerPlace {
  tool: string;
  /** The argument with the answer. */
  field: string;
  id: string;
  /** What did not happen, for the error. */
  refused: string;
}

function placeOf(from: JudgementKind | AnswerPlace): AnswerPlace {
  if (typeof from !== "string") return from;
  return { tool: from, field: "answer", id: "judgement_id", refused: "The answer was not used, and nothing was saved." };
}

/** An answer that cannot be used as it is. */
export class AnswerError extends Error {
  constructor(from: JudgementKind | AnswerPlace, readonly problems: string[]) {
    const { tool, id, refused } = placeOf(from);
    const listed = problems.slice(0, PROBLEMS_LISTED).map((p) => `- ${p}`);
    const more = problems.length - listed.length;
    if (more > 0) listed.push(`- and ${more} more.`);
    super(
      `${refused} Correct ${problems.length === 1 ? "this" : "these"} and call ${tool} again with the same ${id}:\n${listed.join("\n")}`,
    );
    this.name = "AnswerError";
  }
}

/** `answer` as an object. Some clients send an object argument as JSON text. */
function asObject(from: JudgementKind | AnswerPlace, answer: unknown): Record<string, unknown> {
  const { field } = placeOf(from);
  let value = answer;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new AnswerError(from, [`\`${field}\` must be an object, not text that is not JSON.`]);
    }
  }
  if (!isPlainObject(value)) throw new AnswerError(from, [`\`${field}\` must be an object, shaped like ${field}_format.`]);
  return value;
}

/**
 * `answer`, once it matches `format` and `check` finds nothing wrong with
 * it. `check` looks for what a schema cannot state; it gets the answer even
 * when it does not match the format, so that one reply names every problem.
 */
export function checkedAnswer(
  from: JudgementKind | AnswerPlace,
  answer: unknown,
  format: Schema,
  check: (answer: Record<string, unknown>) => string[] = () => [],
): Record<string, unknown> {
  const value = asObject(from, answer);
  const problems = [...problemsWith(compileSchema(format), value).map((p) => p.text), ...check(value)];
  if (problems.length > 0) throw new AnswerError(from, [...new Set(problems)]);
  return value;
}

// ── Scores per criterion (judge, compare and diagnose) ──

/**
 * Criteria one picture of a page often cannot decide: whether a trial
 * renews by itself, how hard it is to cancel, what a button really does,
 * and whether a refusal is respected.
 */
const MAY_BE_UNDECIDABLE = new Set(["forced_continuity", "obstruction", "bait_and_switch", "nagging"]);

export function mayAnswerCannotTell(criterion: Pick<JudgeCriterionSpec, "id" | "kind">): boolean {
  return criterion.kind === "dark_pattern" && MAY_BE_UNDECIDABLE.has(criterion.id);
}

/** For `how_to_answer`, when a criterion may go without a score. */
export const CANNOT_TELL_RULE =
  "Where may_answer_cannot_tell is true and the images do not show enough, send cannot_tell: true with the reason as rationale instead of a score; do not guess.";

const SCORE: Schema = { type: "number", minimum: 0, maximum: 10 };

/** The format of one entry per criterion, scored in each of `scoreFields`; `evidence` asks for what was seen. */
export function criterionEntryFormat(
  criteria: JudgeCriterionSpec[],
  scoreFields: readonly string[],
  { evidence = true }: { evidence?: boolean } = {},
): Schema {
  const undecidable = criteria.some(mayAnswerCannotTell);
  return {
    type: "object",
    required: ["criterion_id", "rationale"],
    properties: {
      criterion_id: { type: "string", enum: criteria.map((c) => c.id) },
      ...Object.fromEntries(scoreFields.map((field) => [field, SCORE])),
      rationale: { type: "string", minLength: 1 },
      ...(evidence ? { evidence: { type: "array", items: { type: "string" } } } : {}),
      ...(undecidable ? { cannot_tell: { type: "boolean" } } : {}),
    },
  };
}

/** What is wrong with `answer[field]` as a list that covers each criterion once. */
export function criterionProblems(
  answer: Record<string, unknown>,
  field: string,
  criteria: JudgeCriterionSpec[],
  scoreFields: readonly string[],
): string[] {
  const entries = Array.isArray(answer[field]) ? (answer[field] as unknown[]) : [];
  const byId = new Map(criteria.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const [i, entry] of entries.entries()) {
    if (!isPlainObject(entry) || typeof entry.criterion_id !== "string") continue;
    const criterion = byId.get(entry.criterion_id);
    if (!criterion) continue;
    const at = `${field}[${i}]`;
    if (seen.has(criterion.id)) problems.push(`\`${at}\` scores \`${criterion.id}\` a second time.`);
    seen.add(criterion.id);
    const missing = scoreFields.filter((f) => entry[f] === undefined);
    if (entry.cannot_tell === true) {
      if (!mayAnswerCannotTell(criterion)) {
        problems.push(`\`${at}\`: \`${criterion.id}\` needs a score; only a criterion with may_answer_cannot_tell can go without.`);
      } else if (missing.length < scoreFields.length) {
        problems.push(`\`${at}\` has a score and cannot_tell: give one or the other.`);
      }
    } else {
      for (const f of missing) problems.push(`\`${at}.${f}\` is missing: \`${criterion.id}\` needs a score from 0 to 10.`);
    }
  }
  const left = criteria.filter((c) => !seen.has(c.id)).map((c) => `\`${c.id}\``);
  if (left.length > 0) problems.push(`\`${field}\` has no entry for ${left.join(", ")}.`);
  return problems;
}

/** The entries of a checked answer that say `cannot_tell`. */
export function notScoredIn(entries: unknown): NotScored[] {
  return (entries as Array<Record<string, unknown>>)
    .filter((e) => e.cannot_tell === true)
    .map((e) => ({ criterion_id: e.criterion_id as string, reason: e.rationale as string }));
}

/** The scored verdicts of a checked answer, in rubric order. */
export function verdictsIn(entries: unknown, criteria: JudgeCriterionSpec[]): JudgeVerdict[] {
  const byId = new Map((entries as Array<Record<string, unknown>>).map((e) => [e.criterion_id, e]));
  return criteria.flatMap((c) => {
    const e = byId.get(c.id);
    if (!e || e.cannot_tell === true) return [];
    return [
      { criterion_id: c.id, score: e.score as number, rationale: e.rationale as string, evidence: (e.evidence as string[] | undefined) ?? [] },
    ];
  });
}

// ── Findings of judge ──

export function judgeFindingFormat(criteria: JudgeCriterionSpec[]): Schema {
  return {
    type: "object",
    required: ["severity", "description", "recommendation"],
    properties: {
      severity: { type: "string", enum: ["critical", "high", "medium", "low"] },
      criterion_id: { enum: [...criteria.map((c) => c.id), null] },
      description: { type: "string", minLength: 1 },
      location: { type: "string" },
      recommendation: { type: "string", minLength: 1 },
    },
  };
}

export function judgeFindingsIn(findings: unknown): JudgeFinding[] {
  return ((findings as Array<Record<string, unknown>> | undefined) ?? []).map((f) => ({
    severity: f.severity as JudgeFinding["severity"],
    criterion_id: (f.criterion_id as string | null | undefined) ?? null,
    description: f.description as string,
    ...(f.location ? { location: f.location as string } : {}),
    recommendation: f.recommendation as string,
  }));
}
