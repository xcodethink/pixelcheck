/**
 * `compare` primitive — A/B page comparison primitive.
 *
 * With a vision model, two modes:
 *   - `double_blind` (default): judges each side independently with the
 *     same rubric, then runs ONE synthesis vision call that sees both
 *     screenshots and emits per-criterion winners. 3 vision calls total
 *     (with the two judges parallelised, wall-clock ≈ 2 calls).
 *   - `fast`: 1 vision call sees both screenshots side-by-side and
 *     emits per-side scores + winners directly. Cheaper (~3× cheaper)
 *     but vulnerable to anchoring bias — the model's absolute scores
 *     get dragged toward the difference between the two sides.
 *
 * Without one, `requestCompare` returns both pages for the AI that called to
 * judge, and `answerCompare` makes the result of its answer (`single_pass`).
 * That AI sees both pages at once, so it scores them in one pass; which page
 * comes first is picked at random and not said, so that being first favours
 * neither side. It gave the two addresses, so it is never called blind.
 *
 * Why double-blind by default? Commercial UX-review practice (Nielsen
 * Norman, Baymard Institute) evaluates each candidate independently
 * before being compared, so absolute scores aren't contaminated by the
 * difference between the two pages. Same logic in code review,
 * scientific peer review, and legal evaluation. ADR-014 has the full
 * rationale and the rejected alternatives.
 *
 * Cost-guard: every vision call goes through `callVision`, which already
 * wires the daily ledger + AsyncLocalStorage per-run scope.
 *
 * Test seams: `_judge` (replace per-side judge), `_callVision` (stub the
 * synthesis call). Production callers never set these.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { pixelcheckHome } from "../home-dir.js";
import { getLogger } from "../logger.js";
import { DEFAULT_MODELS } from "../models.js";
import { explainProblem, type PageProblem } from "../block-page.js";
import { callVision, extractJson } from "../llm.js";
import { compressForVision } from "../image.js";
import { readScreenshotFile } from "../screenshot-file.js";
import { RESULT_SCHEMA_VERSION } from "../result-schema.js";
import type {
  CompareCriterionVerdict,
  CompareMode,
  CompareResultShape,
  CompareSide,
  CompareWinner,
  JudgeCriterionSpec,
  JudgementRequest,
  JudgeRubricKind,
  JudgeResultShape,
  NotScored,
} from "../result-schema.js";
import type { Schema } from "../schema-problems.js";
import {
  CANNOT_TELL_RULE,
  checkedAnswer,
  criterionEntryFormat,
  criterionProblems,
  mayAnswerCannotTell,
  notScoredIn,
} from "../judgement/answer.js";
import {
  CALLER_MODEL,
  lookAtImages,
  numbered,
  READING_RULES,
  requestJudgement,
  sendAnswer,
  writeImageParts,
  type BaseMaterial,
} from "../judgement/request.js";
import {
  judge,
  resolveCriteria,
  type ExistingCapture,
  type JudgeOptions,
} from "./judge.js";
import { see, type SeePersonaHints, type WaitFor } from "./see.js";

const log = getLogger("primitive.compare");

// ─────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────

export interface CompareSideInput {
  /** Target URL. Either url or capture must be set. */
  url?: string;
  /** Pre-captured snapshot. Wins over url if both set. */
  capture?: ExistingCapture;
  /** Per-side persona hints forwarded to the upstream judge → see capture. */
  persona?: SeePersonaHints;
  /** Per-side viewport override (e.g. mobile vs desktop comparison). */
  viewport?: { width: number; height: number };
}

export interface CompareOptions {
  /** Side A. */
  a: CompareSideInput;
  /** Side B. */
  b: CompareSideInput;

  /** Strategy. Default `"double_blind"`. */
  mode?: CompareMode;

  /** Built-in rubrics to apply. Default `["aesthetic"]`. */
  rubrics?: JudgeRubricKind[];

  /** Caller-supplied custom criteria. Same shape as judge. */
  customCriteria?: Array<Omit<JudgeCriterionSpec, "kind">>;

  /** Shared see-style options forwarded to both sides if they capture. */
  waitFor?: WaitFor;
  fullPage?: boolean;
  includeDom?: boolean;
  includeConsole?: boolean;
  timeoutMs?: number;
  headless?: boolean;

  /** Per-call artifacts root. Default: `$AUDIT_COMPARES_DIR` or `~/.pixelcheck/compares/`. */
  artifactsRoot?: string;

  /** Vision model. Default `DEFAULT_COMPARE_MODEL`. */
  model?: string;

  /** Test seams. */
  _judge?: typeof judge;
  _callVision?: typeof callVision;
}

export type CompareResult = CompareResultShape;

// ─────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────

export const DEFAULT_COMPARE_MODE: CompareMode = "double_blind";
export const DEFAULT_COMPARE_MODEL: string = DEFAULT_MODELS.critic;

export function defaultCompareArtifactsRoot(): string {
  const envDir = process.env.AUDIT_COMPARES_DIR;
  if (envDir && envDir.length > 0) return envDir;
  return path.join(pixelcheckHome(), "compares");
}

function makeRunDir(root: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  const dir = path.join(root, `${ts}-${rand}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ─────────────────────────────────────────────────────────────
// Synthesis prompt (used by both modes)
// ─────────────────────────────────────────────────────────────

export function buildCompareSystemPrompt(args: {
  criteria: JudgeCriterionSpec[];
  mode: CompareMode;
}): string {
  const criterionLines = args.criteria
    .map(
      (c) =>
        `  - id: ${c.id}\n    label: ${c.label}\n    kind: ${c.kind}\n    rubric: ${c.description}`,
    )
    .join("\n");

  const modeNote =
    args.mode === "double_blind"
      ? `You will be given TWO screenshots labelled SIDE A and SIDE B, plus the per-side judgements that were already made independently for each. Use the prior judgements as context, but emit your own winner for each criterion based on what you see in BOTH screenshots side by side.`
      : `You will be given TWO screenshots labelled SIDE A and SIDE B. Score each side on every criterion AND pick a winner per criterion in the same call.`;

  return `You are a senior product designer doing an A/B comparison of two web pages.

${modeNote}

For EACH criterion in the rubric, return a per_criterion entry:
- criterion_id: the exact id from the rubric (snake_case, never paraphrased)
- score_a: number 0..10 ${args.mode === "fast" ? "(REQUIRED — score side A on this criterion)" : "(may be null if you defer to the prior judgement of side A)"}
- score_b: number 0..10 ${args.mode === "fast" ? "(REQUIRED — score side B on this criterion)" : "(may be null if you defer to the prior judgement of side B)"}
- winner: "a" | "b" | "tie"
- rationale: ONE sentence grounded in observed evidence from BOTH sides (cite a specific element on each side that drove the verdict)

Also return:
- overall_winner: "a" | "b" | "tie" — across all criteria, which side wins overall? Tie if no clear majority.
- summary: 1-3 sentences describing the dominant difference between A and B (what you'd tell a designer in the corridor).

CRITICAL ANTI-HALLUCINATION RULES:
- ONLY report text you can ACTUALLY READ in the screenshots. Never guess what a typical landing page would say.
- Quote rendered text character for character in your rationale. Don't normalise.
- If a region is too small/blurry to read, say so rather than fabricating contents.
- For dark-pattern criteria: 10 = no dark pattern detected, 0 = blatant dark pattern. Don't invert direction.

You MUST return a single valid JSON object with this exact shape:
{
  "per_criterion": [
    { "criterion_id": "...", "score_a": 0..10|null, "score_b": 0..10|null, "winner": "a"|"b"|"tie", "rationale": "..." }
  ],
  "overall_winner": "a" | "b" | "tie",
  "summary": "..."
}

Rubric to compare on:
${criterionLines}

Return ONLY the JSON. No prose, no code fences. The per_criterion array MUST contain exactly one entry per criterion above (do not skip any). Use the exact criterion_id strings.`;
}

export function buildCompareUserPrompt(args: {
  criteria: JudgeCriterionSpec[];
  judgeA?: JudgeResultShape | null;
  judgeB?: JudgeResultShape | null;
}): string {
  const ids = args.criteria.map((c) => c.id).join(", ");
  const lines: string[] = [
    `Compare side A vs side B on these criteria: ${ids}.`,
    `Return JSON only matching the schema in the system prompt.`,
  ];
  if (args.judgeA && args.judgeB) {
    lines.push("");
    lines.push("Prior independent judgements (for context — you are not bound by them):");
    lines.push(`SIDE A overall_score: ${args.judgeA.overall_score ?? "n/a"}`);
    for (const v of args.judgeA.verdicts) {
      lines.push(`  A.${v.criterion_id}: ${v.score} — ${v.rationale}`);
    }
    lines.push(`SIDE B overall_score: ${args.judgeB.overall_score ?? "n/a"}`);
    for (const v of args.judgeB.verdicts) {
      lines.push(`  B.${v.criterion_id}: ${v.score} — ${v.rationale}`);
    }
  }
  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────
// Primitive
// ─────────────────────────────────────────────────────────────

/** What is compared, and by what. */
interface CompareSubject {
  mode: CompareMode;
  rubrics: JudgeRubricKind[];
  criteria: JudgeCriterionSpec[];
  started_at: string;
  artifacts_dir: string;
}

/** What came of comparing. */
interface CompareOutcome {
  /** Set when the comparison failed. */
  error?: string;
  perCriterion: CompareCriterionVerdict[];
  overallWinner: CompareWinner;
  summary: string | null;
  notScored?: NotScored[];
  firstSide?: "a" | "b";
  model: string;
  costUsd: number;
  durationMs: number;
}

const FAILED = { perCriterion: [], overallWinner: "tie", summary: null } as const;

const sideDir = (subject: CompareSubject, side: "a" | "b") => path.join(subject.artifacts_dir, side);

/** The subject of a call, before its pages were captured, with a folder for each side's files. */
function compareSubject(opts: CompareOptions, mode: CompareMode): CompareSubject {
  if (!opts.a.url && !opts.a.capture) {
    throw new Error("compare: side A requires either `url` or `capture`");
  }
  if (!opts.b.url && !opts.b.capture) {
    throw new Error("compare: side B requires either `url` or `capture`");
  }
  const { criteria, rubrics } = resolveCriteria({
    rubrics: opts.rubrics,
    customCriteria: opts.customCriteria,
  });
  const artifactsRoot = opts.artifactsRoot ?? defaultCompareArtifactsRoot();
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
  const subject = { mode, rubrics, criteria, started_at: new Date().toISOString(), artifacts_dir: makeRunDir(artifactsRoot) };
  for (const side of ["a", "b"] as const) fs.mkdirSync(sideDir(subject, side), { recursive: true, mode: 0o700 });
  return subject;
}

/** One side as the result holds it. */
function compareSide(
  input: CompareSideInput,
  capture: SideCapture | null,
  judged: JudgeResultShape | null,
  dir: string,
): CompareSide {
  const problem = judged?.page_problem ?? capture?.page_problem;
  return {
    url_input: capture?.url_input ?? input.url ?? "",
    url_final: capture?.url_final ?? input.url ?? "",
    title: capture?.title ?? "",
    judge: judged,
    screenshot: judged?.screenshot ?? captureToScreenshot(capture),
    ...(problem ? { page_problem: problem } : {}),
    ...((judged ?? capture)?.may_still_be_loading ? { may_still_be_loading: true } : {}),
    artifacts_dir: judged?.artifacts_dir ?? dir,
  };
}

/** The result of a comparison, also written to `compare.json` in its folder. */
function compareResult(
  subject: CompareSubject,
  sides: { a: CompareSide; b: CompareSide },
  outcome: CompareOutcome,
): CompareResult {
  const { error, notScored = [], firstSide } = outcome;
  const result: CompareResult = {
    schema_version: RESULT_SCHEMA_VERSION,
    mode: subject.mode,
    rubrics: subject.rubrics,
    criteria: subject.criteria,
    started_at: subject.started_at,
    finished_at: new Date().toISOString(),
    status: error === undefined ? "ok" : "error",
    error,
    side_a: sides.a,
    side_b: sides.b,
    ...(firstSide ? { first_side: firstSide } : {}),
    per_criterion: outcome.perCriterion,
    ...(notScored.length > 0 ? { not_scored: notScored } : {}),
    overall_winner: outcome.overallWinner,
    summary: outcome.summary,
    artifacts_dir: subject.artifacts_dir,
    model: outcome.model,
    cost_usd: outcome.costUsd,
    duration_ms: outcome.durationMs,
  };

  // Sidecar JSON for replay.
  try {
    fs.writeFileSync(
      path.join(subject.artifacts_dir, "compare.json"),
      JSON.stringify(result, null, 2) + "\n",
      "utf8",
    );
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "compare: failed to write compare.json sidecar",
    );
  }

  return result;
}

export async function compare(opts: CompareOptions): Promise<CompareResult> {
  const t0 = Date.now();
  const mode: CompareMode = opts.mode ?? DEFAULT_COMPARE_MODE;
  const subject = compareSubject(opts, mode);
  const { criteria } = subject;
  const model = opts.model ?? DEFAULT_COMPARE_MODEL;
  const sideADir = sideDir(subject, "a");
  const sideBDir = sideDir(subject, "b");

  const judgeImpl = opts._judge ?? judge;
  const callVisionImpl = opts._callVision ?? callVision;

  let costUsd = 0;
  let outcome: Pick<CompareOutcome, "error" | "perCriterion" | "overallWinner" | "summary">;
  let judgeA: JudgeResultShape | null = null;
  let judgeB: JudgeResultShape | null = null;

  let sideACapture: SideCapture | null = opts.a.capture ?? null;
  let sideBCapture: SideCapture | null = opts.b.capture ?? null;

  try {
    if (mode === "double_blind") {
      // Double-blind: kick off both judges in parallel for wall-clock parity
      // with fast mode. Each judge can capture independently.
      const [resA, resB] = await Promise.all([
        judgeImpl(buildJudgeOpts(opts, "a", criteria, sideADir, model)),
        judgeImpl(buildJudgeOpts(opts, "b", criteria, sideBDir, model)),
      ]);
      judgeA = resA;
      judgeB = resB;
      costUsd += resA.cost_usd + resB.cost_usd;

      if (resA.status !== "ok") {
        throw new Error(`compare: side A judge failed: ${resA.error ?? "unknown"}`);
      }
      if (resB.status !== "ok") {
        throw new Error(`compare: side B judge failed: ${resB.error ?? "unknown"}`);
      }

      sideACapture = sideACapture ?? captureFromJudge(resA);
      sideBCapture = sideBCapture ?? captureFromJudge(resB);
    } else {
      // Fast mode: only the captures; the synthesis call below emits the
      // only scores.
      const captures = await forBothSides((side) =>
        ensureCapture(opts[side], side === "a" ? sideADir : sideBDir, model, opts, judgeImpl),
      );
      sideACapture = captures.a;
      sideBCapture = captures.b;
    }

    // Synthesis vision call. Both modes share this step; double-blind passes
    // the prior judgements as context, fast mode emits the only scores here.
    if (!sideACapture || !sideBCapture) {
      throw new Error("compare: missing captures for synthesis call");
    }

    const synthesis = await runCompareSynthesis({
      criteria,
      mode,
      sideACapture,
      sideBCapture,
      judgeA,
      judgeB,
      model,
      callVisionImpl,
    });
    costUsd += synthesis.costUsd;
    outcome = synthesis;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn(
      { err: error, runDir: subject.artifacts_dir },
      "compare: failed",
    );
    outcome = { error, ...FAILED, perCriterion: [] };
  }

  const { error, perCriterion, overallWinner, summary } = outcome;
  return compareResult(
    subject,
    {
      a: compareSide(opts.a, sideACapture, judgeA, sideADir),
      b: compareSide(opts.b, sideBCapture, judgeB, sideBDir),
    },
    { error, perCriterion, overallWinner, summary, model, costUsd, durationMs: Date.now() - t0 },
  );
}

// ─────────────────────────────────────────────────────────────
// Judged by the AI that called the tool
// ─────────────────────────────────────────────────────────────

/** What a compare call without a model keeps until its answer comes. */
export interface CompareMaterial extends BaseMaterial {
  subject: CompareSubject;
  sides: { a: CompareSide; b: CompareSide };
  /** The side shown first. The request does not say it. */
  first: "a" | "b";
  answer_format: Schema;
  durationMs: number;
}

const SCORE_FIELDS = ["score_first", "score_second"] as const;

/** What an answer to a compare request looks like. */
function compareAnswerFormat(criteria: JudgeCriterionSpec[]): Schema {
  return {
    type: "object",
    required: ["per_criterion"],
    properties: {
      per_criterion: { type: "array", items: criterionEntryFormat(criteria, SCORE_FIELDS, { evidence: false }) },
      overall_winner: { type: "string", enum: ["first", "second", "tie"] },
      summary: { type: "string" },
    },
  };
}

/**
 * Capture both pages and return what the calling AI needs to compare them.
 * Calls no model. When a page cannot be captured, returns the same error
 * result as {@link compare}.
 */
export async function requestCompare(opts: CompareOptions): Promise<JudgementRequest | CompareResult> {
  const t0 = Date.now();
  const subject = compareSubject(opts, "single_pass");
  const { criteria, artifacts_dir } = subject;
  const captured: { a: SideCapture | null; b: SideCapture | null } = { a: null, b: null };
  const sides = () => ({
    a: compareSide(opts.a, captured.a ?? opts.a.capture ?? null, null, sideDir(subject, "a")),
    b: compareSide(opts.b, captured.b ?? opts.b.capture ?? null, null, sideDir(subject, "b")),
  });
  try {
    await forBothSides(async (side) => {
      captured[side] = await ensureCapture(opts[side], sideDir(subject, side), CALLER_MODEL, opts, judge);
    });
    const first = crypto.randomInt(2) === 0 ? "a" : "b";
    const second = first === "a" ? "b" : "a";
    const parts = await forBothSides(async (side) =>
      writeImageParts(
        readScreenshotFile(captured[side]!.screenshot_path),
        artifacts_dir,
        side === first ? "first" : "second",
      ),
    );
    const images = numbered([...parts[first], ...parts[second]]);
    const answerFormat = compareAnswerFormat(criteria);
    const problem = (side: "a" | "b", which: string): string[] => {
      const found = captured[side]?.page_problem;
      return found ? [`${which} page: ${explainProblem(found)}`] : [];
    };
    const material: CompareMaterial = {
      subject,
      sides: sides(),
      first,
      images,
      answer_format: answerFormat,
      durationMs: Date.now() - t0,
    };
    return requestJudgement("compare", material, criteria, {
      how_to_answer: [
        "Two pages, shown as the first and the second in an order picked at random; the result says which was which.",
        lookAtImages("compare", images),
        ...problem(first, "First"),
        ...problem(second, "Second"),
        "Score both pages on every criterion from 0 to 10; 10 is best, and for a dark pattern it means there is none. Give each criterion a one-sentence rationale naming what you saw on each page.",
        ...(criteria.some(mayAnswerCannotTell) ? [CANNOT_TELL_RULE] : []),
        READING_RULES,
        "In summary, say what the main difference is.",
        sendAnswer("compare", "to get the winners worked out from the scores and saved"),
      ].join(" "),
      answer_format: answerFormat,
      ...(captured.a?.may_still_be_loading || captured.b?.may_still_be_loading ? { may_still_be_loading: true } : {}),
      artifacts_dir,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn({ err: error, runDir: artifacts_dir }, "compare: could not capture the pages to be compared");
    return compareResult(subject, sides(), {
      error,
      ...FAILED,
      perCriterion: [],
      model: CALLER_MODEL,
      costUsd: 0,
      durationMs: Date.now() - t0,
    });
  }
}

/**
 * The result of the comparison `material` with the calling AI's `answer`.
 * Throws `AnswerError`, and writes nothing, when the answer cannot be used.
 */
export function answerCompare(material: CompareMaterial, answer: unknown): CompareResult {
  const { subject, first } = material;
  const { criteria } = subject;
  const second = first === "a" ? "b" : "a";
  const { per_criterion, overall_winner, summary } = checkedAnswer("compare", answer, material.answer_format, (a) =>
    criterionProblems(a, "per_criterion", criteria, SCORE_FIELDS),
  );
  const byId = new Map((per_criterion as Array<Record<string, unknown>>).map((e) => [e.criterion_id, e]));
  const perCriterion = criteria.flatMap((c): CompareCriterionVerdict[] => {
    const e = byId.get(c.id);
    if (!e || e.cannot_tell === true) return [];
    const scores = { [first]: e.score_first as number, [second]: e.score_second as number } as Record<"a" | "b", number>;
    return [
      {
        criterion_id: c.id,
        score_a: scores.a,
        score_b: scores.b,
        winner: reconcileWinner(scores.a, scores.b, "tie"),
        rationale: e.rationale as string,
      },
    ];
  });
  const stated = overall_winner === "first" ? first : overall_winner === "second" ? second : overall_winner === "tie" ? "tie" : null;
  return compareResult(subject, material.sides, {
    perCriterion,
    ...overallWinnerOf(perCriterion, stated, typeof summary === "string" && summary !== "" ? summary : null, "answer"),
    notScored: notScoredIn(per_criterion),
    firstSide: first,
    model: CALLER_MODEL,
    costUsd: 0,
    durationMs: material.durationMs,
  });
}

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

/**
 * `work` for both sides at once. Throws the failure of one only when the
 * other has ended too, so that no browser and no file write is left running
 * behind the reply.
 */
async function forBothSides<T>(work: (side: "a" | "b") => Promise<T>): Promise<{ a: T; b: T }> {
  const [a, b] = await Promise.allSettled([work("a"), work("b")]);
  if (a.status === "rejected") throw a.reason;
  if (b.status === "rejected") throw b.reason;
  return { a: a.value, b: b.value };
}

function buildJudgeOpts(
  opts: CompareOptions,
  side: "a" | "b",
  criteria: JudgeCriterionSpec[],
  artifactsRoot: string,
  model: string,
): JudgeOptions {
  const sideOpts = side === "a" ? opts.a : opts.b;
  // Pass criteria explicitly so judge applies the EXACT rubric set we want
  // (avoids re-resolving from rubrics alone, which would dedupe customs
  // away if the caller's rubrics array lacks "custom").
  return {
    url: sideOpts.url,
    capture: sideOpts.capture,
    persona: sideOpts.persona,
    viewport: sideOpts.viewport,
    rubrics: opts.rubrics,
    customCriteria: opts.customCriteria,
    waitFor: opts.waitFor,
    fullPage: opts.fullPage,
    includeDom: opts.includeDom,
    includeConsole: opts.includeConsole,
    timeoutMs: opts.timeoutMs,
    headless: opts.headless,
    model,
    artifactsRoot,
  };
}

function captureFromJudge(j: JudgeResultShape): ExistingCapture | null {
  if (!j.screenshot) return null;
  return {
    url_input: j.url_input,
    url_final: j.url_final,
    title: j.title,
    screenshot_path: j.screenshot.path,
    loaded_at: j.loaded_at,
    dom: j.dom,
    console: j.console,
  };
}

function captureToScreenshot(
  cap: ExistingCapture | null,
): JudgeResultShape["screenshot"] {
  if (!cap) return null;
  try {
    const buf = readScreenshotFile(cap.screenshot_path);
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    return {
      path: cap.screenshot_path,
      sha256: sha,
      bytes: buf.length,
    };
  } catch {
    return null;
  }
}

/** A side's capture, and whether its page was still changing when taken. */
type SideCapture = ExistingCapture & { may_still_be_loading?: boolean; page_problem?: PageProblem };

/**
 * Capture one side without judging it: its screenshot, DOM and console with
 * `see` (no goal, so no model call). In fast mode the synthesis call is the
 * only vision call; when the calling AI judges there is none.
 *
 * This used to run `judge` with a stand-in model that answered `{}`.
 * That judge result went into the result cache under the same key as a
 * real `judge` of the page, so a real `judge` within the cache's lifetime
 * got back a result with no scores; and a judge that reports an
 * unreadable reply as a failure made fast mode fail outright. A test that
 * replaces judge (`_judge`) still has it called for the capture.
 */
async function ensureCapture(
  side: CompareSideInput,
  artifactsRoot: string,
  model: string,
  opts: CompareOptions,
  judgeImpl: typeof judge,
): Promise<SideCapture> {
  if (side.capture) return side.capture;
  if (!side.url) {
    throw new Error("compare: side has neither url nor capture");
  }
  if (!opts._judge) {
    const captured = await see({
      url: side.url,
      persona: side.persona,
      viewport: side.viewport,
      waitFor: opts.waitFor,
      fullPage: opts.fullPage,
      includeDom: opts.includeDom,
      includeConsole: opts.includeConsole,
      timeoutMs: opts.timeoutMs,
      headless: opts.headless,
      artifactsRoot,
    });
    if (captured.status !== "ok") {
      throw new Error(`compare: capture failed for ${side.url}: ${captured.error ?? "unknown"}`);
    }
    if (!captured.screenshot) throw new Error(`compare: capture had no screenshot for ${side.url}`);
    return {
      url_input: captured.url_input,
      url_final: captured.url_final,
      title: captured.title,
      screenshot_path: captured.screenshot.path,
      loaded_at: captured.loaded_at,
      dom: captured.dom,
      console: captured.console,
      may_still_be_loading: captured.may_still_be_loading,
      page_problem: captured.page_problem,
    };
  }
  // A test that replaces judge gets it called for the capture.
  const noop = async () => ({ text: "{}", inputTokens: 0, outputTokens: 0, costUsd: 0 });
  const captureJudge = await judgeImpl({
    url: side.url,
    persona: side.persona,
    viewport: side.viewport,
    waitFor: opts.waitFor,
    fullPage: opts.fullPage,
    includeDom: opts.includeDom,
    includeConsole: opts.includeConsole,
    timeoutMs: opts.timeoutMs,
    headless: opts.headless,
    artifactsRoot,
    model,
    cache: false,
    _callVision: noop,
  });
  if (captureJudge.status !== "ok") {
    throw new Error(`compare: capture failed for ${side.url}: ${captureJudge.error}`);
  }
  const cap = captureFromJudge(captureJudge);
  if (!cap) throw new Error(`compare: capture had no screenshot for ${side.url}`);
  return cap;
}

interface CompareSynthesisRaw {
  /** Set when the call gave no comparison; the rest then says nothing. */
  error?: string;
  perCriterion: CompareCriterionVerdict[];
  overallWinner: CompareWinner;
  summary: string | null;
  costUsd: number;
}

export async function runCompareSynthesis(args: {
  criteria: JudgeCriterionSpec[];
  mode: CompareMode;
  sideACapture: ExistingCapture;
  sideBCapture: ExistingCapture;
  judgeA: JudgeResultShape | null;
  judgeB: JudgeResultShape | null;
  model: string;
  callVisionImpl: typeof callVision;
}): Promise<CompareSynthesisRaw> {
  // Deliberately single-image per side (not compressForVisionMulti): the
  // synthesis hinges on labelled "SIDE A" vs "SIDE B" frames, and slicing each
  // side into N images would destroy that pairing (the model could not tell
  // which slices belong to which side). compressForVision still enforces the
  // 8000px hard limit, so tall pages downscale safely instead of 400-ing.
  // A side's capture can come from the caller, so its path is read only
  // when it is a PNG, JPEG or WebP image.
  const bufA = readScreenshotFile(args.sideACapture.screenshot_path);
  const bufB = readScreenshotFile(args.sideBCapture.screenshot_path);
  const compA = await compressForVision(bufA);
  const compB = await compressForVision(bufB);

  const systemPrompt = buildCompareSystemPrompt({
    criteria: args.criteria,
    mode: args.mode,
  });
  const userPrompt = buildCompareUserPrompt({
    criteria: args.criteria,
    judgeA: args.judgeA,
    judgeB: args.judgeB,
  });

  const resp = await args.callVisionImpl({
    model: args.model,
    systemPrompt,
    userPrompt,
    images: [
      { base64: compA.base64, mediaType: compA.mediaType, label: "SIDE A:" },
      { base64: compB.base64, mediaType: compB.mediaType, label: "SIDE B:" },
    ],
    maxTokens: 4096,
  });

  // Sides nobody compared are not a tie.
  const failed = (error: string): CompareSynthesisRaw => ({ error, ...FAILED, perCriterion: [], costUsd: resp.costUsd });
  if (resp.noAnswer) return failed(`The vision model gave no comparison. ${resp.noAnswer}`);

  let parsed: unknown;
  try {
    parsed = extractJson(resp.text);
  } catch (err) {
    return failed(
      `The vision model's reply could not be read as JSON (${err instanceof Error ? err.message : String(err)}). Call compare again; if it repeats, the model is not following the prompt.`,
    );
  }

  const read = parseCompareRawJson(parsed, args.criteria);
  if (read.perCriterion.length === 0 && !statedWinner(parsed)) {
    return failed("The vision model's reply has no usable comparison: no winner for a known criterion, and no overall winner. Call compare again.");
  }
  return { ...read, costUsd: resp.costUsd };
}

const WINNERS: ReadonlySet<unknown> = new Set<CompareWinner>(["a", "b", "tie"]);

/** The overall winner a model reply names, or null. */
function statedWinner(raw: unknown): CompareWinner | null {
  const named = raw && typeof raw === "object" ? (raw as Record<string, unknown>).overall_winner : undefined;
  return WINNERS.has(named) ? (named as CompareWinner) : null;
}

export function parseCompareRawJson(
  raw: unknown,
  criteria: JudgeCriterionSpec[],
): {
  perCriterion: CompareCriterionVerdict[];
  overallWinner: CompareWinner;
  summary: string | null;
} {
  const obj = (raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  const allowedIds = new Set(criteria.map((c) => c.id));

  const arr = Array.isArray(obj.per_criterion) ? (obj.per_criterion as unknown[]) : [];
  const perCriterion: CompareCriterionVerdict[] = [];
  const seen = new Set<string>();
  for (const v of arr) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const id = typeof o.criterion_id === "string" ? o.criterion_id : "";
    if (!allowedIds.has(id)) continue;
    const w = typeof o.winner === "string" ? o.winner : "";
    if (!WINNERS.has(w)) continue;
    // Given twice, a criterion would count twice towards the winner.
    if (seen.has(id)) continue;
    seen.add(id);
    const scoreA = clampScoreOrNull(o.score_a);
    const scoreB = clampScoreOrNull(o.score_b);
    perCriterion.push({
      criterion_id: id,
      score_a: scoreA,
      score_b: scoreB,
      winner: reconcileWinner(scoreA, scoreB, w as CompareWinner),
      rationale: typeof o.rationale === "string" ? o.rationale : "",
    });
  }

  const stated = statedWinner(raw);
  const summary = typeof obj.summary === "string" && obj.summary.length > 0 ? obj.summary : null;

  return { perCriterion, ...overallWinnerOf(perCriterion, stated, summary, "model") };
}

/**
 * The overall winner is the side that won more criteria, so that it agrees
 * with the list above it. When the judge named another one, the summary says
 * so. When both sides won as many, the judge's choice decides, or else it is
 * a tie.
 */
function overallWinnerOf(
  perCriterion: CompareCriterionVerdict[],
  stated: CompareWinner | null,
  summary: string | null,
  judgedBy: "model" | "answer",
): { overallWinner: CompareWinner; summary: string | null } {
  const majority = majorityWinner(perCriterion);
  if (majority === "tie") return { overallWinner: stated ?? "tie", summary };
  if (stated === null || stated === majority) return { overallWinner: majority, summary };
  const won = (side: CompareWinner) => perCriterion.filter((v) => v.winner === side).length;
  const other = majority === "a" ? "b" : "a";
  const said = stated === "tie" ? "called it a tie" : `named ${stated} the overall winner`;
  const note = `The ${judgedBy} ${said}, but ${majority} won more criteria (${won(majority)} to ${won(other)}).`;
  return { overallWinner: majority, summary: summary ? `${summary} ${note}` : note };
}

/**
 * Reconcile a stated per-criterion winner against its numeric scores.
 *
 * When both side scores are present they are the objective signal — a stated
 * winner that contradicts them is a model self-inconsistency (e.g. it labels
 * "a" the winner while scoring a:3 b:8). Derive the winner from the scores so
 * the verdict is internally coherent. When a score is missing (fast mode can
 * emit labels only) there's nothing to cross-check against, so keep the
 * stated label.
 */
function reconcileWinner(
  scoreA: number | null,
  scoreB: number | null,
  stated: CompareWinner,
): CompareWinner {
  if (scoreA === null || scoreB === null) return stated;
  if (scoreA > scoreB) return "a";
  if (scoreB > scoreA) return "b";
  return "tie";
}

function clampScoreOrNull(v: unknown): number | null {
  // `Number` reads "", false and [] as 0, which would be the worst score.
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  return Math.min(10, Math.max(0, n));
}

export function majorityWinner(verdicts: CompareCriterionVerdict[]): CompareWinner {
  if (verdicts.length === 0) return "tie";
  let a = 0;
  let b = 0;
  for (const v of verdicts) {
    if (v.winner === "a") a++;
    else if (v.winner === "b") b++;
  }
  if (a > b) return "a";
  if (b > a) return "b";
  return "tie";
}
