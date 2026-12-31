/**
 * `judge` primitive — single-page rubric-driven critic.
 *
 * Intent: an AI agent (or a human via MCP) hands us a URL and a set of
 * rubrics ("aesthetic", "dark_pattern", or a custom criteria list) and
 * gets back a structured verdict — one score 0..10 per criterion, plus
 * severity-graded findings with on-screen locations.
 *
 * Architectural placement (vs. the existing `runCritic` in critic.ts):
 *   - `runCritic` is persona × scenario × dimension scoring, used by
 *     the audit run and tightly coupled to scenario YAML. It scores
 *     dimensions defined per-scenario.
 *   - `judge` is rubric × URL with no scenario YAML. The rubric is
 *     reified data the prompt is built from (criteria id+label+description),
 *     so external consumers can join verdicts back to the rubric and
 *     compose new rubrics without prompt-engineering.
 *
 * Cost-guard: the single vision call goes through `callVision`, which
 * wires the daily ledger + AsyncLocalStorage per-run scope.
 *
 * Test seams: `_see` (replace the upstream capture) + `_callVision` (stub
 * the LLM). Production callers never set these.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { pixelcheckHome } from "../home-dir.js";
import { getLogger } from "../logger.js";
import { DEFAULT_MODELS } from "../models.js";
import type { PageProblem } from "../block-page.js";
import { callVision, extractJson, type VisionResponse } from "../llm.js";
import { compressForVisionMulti } from "../image.js";
import { readScreenshotFile } from "../screenshot-file.js";
import { RESULT_SCHEMA_VERSION } from "../result-schema.js";
import type {
  JudgeCriterionSpec,
  JudgeFinding,
  JudgeRubricKind,
  JudgementRequest,
  JudgeResultShape,
  JudgeVerdict,
  NotScored,
} from "../result-schema.js";
import type { Schema } from "../schema-problems.js";
import {
  CANNOT_TELL_RULE,
  checkedAnswer,
  criterionEntryFormat,
  criterionProblems,
  judgeFindingFormat,
  judgeFindingsIn,
  mayAnswerCannotTell,
  notScoredIn,
  verdictsIn,
} from "../judgement/answer.js";
import {
  CALLER_MODEL,
  lookAtImages,
  READING_RULES,
  requestJudgement,
  sendAnswer,
  writeImageParts,
  type BaseMaterial,
} from "../judgement/request.js";
import { cacheEnabledFor, withResultCache } from "../result-cache.js";
import {
  see,
  type SeeOptions,
  type SeePersonaHints,
  type SeeResult,
  type WaitFor,
} from "./see.js";
import { AESTHETIC_CRITERIA } from "../critics/aesthetic.js";
import { DARK_PATTERN_CRITERIA } from "../critics/dark-pattern.js";
import { buildVisualScoring } from "../visual-collector.js";
import { DEFAULT_WAIT_CACHE_KEY } from "../page-settle.js";

const log = getLogger("primitive.judge");

// ─────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────

export interface JudgeOptions {
  /** Target URL. Required when `capture` is not provided. */
  url?: string;
  /**
   * Pre-captured page snapshot (e.g. from a prior `see()` or `extract()`).
   * When provided, judge skips capture and runs straight to the vision call.
   * Either `url` or `capture` must be set; if both are set, `capture` wins
   * and `url` is recorded as `url_input` only.
   */
  capture?: ExistingCapture;

  /**
   * Built-in rubrics to apply. Default: `["aesthetic"]`.
   * Multiple rubrics compose: their criteria are concatenated and the
   * single vision call covers all of them.
   */
  rubrics?: JudgeRubricKind[];

  /**
   * Caller-supplied custom criteria. When non-empty, `rubrics` is
   * augmented with `"custom"` and these criteria are appended verbatim.
   * Use this for one-off rubrics ("How well does this page explain
   * pricing tiers?") without modifying built-in rubrics.
   */
  customCriteria?: Array<Omit<JudgeCriterionSpec, "kind">>;

  /** Persona hints forwarded to `see` if a fresh capture is taken. */
  persona?: SeePersonaHints;
  waitFor?: WaitFor;
  viewport?: { width: number; height: number };
  fullPage?: boolean;
  includeDom?: boolean;
  includeConsole?: boolean;
  timeoutMs?: number;
  headless?: boolean;

  /** Where to write per-call artifacts. Default: `$AUDIT_JUDGES_DIR` or `~/.pixelcheck/judges/`. */
  artifactsRoot?: string;

  /** Vision critic model id. Default `DEFAULT_JUDGE_MODEL`. */
  model?: string;

  /**
   * Result cache. Caching is on by default, except that
   * localhost and private network addresses are not cached
   * unless this is `true`. The cache key
   * covers url (or capture screenshot sha + url_final), rubrics,
   * customCriteria, persona/viewport, and model — anything that
   * would change the verdict.
   */
  cache?: boolean;
  cacheBust?: boolean;
  cacheTtlMs?: number;

  /** Test seams. */
  _see?: typeof see;
  _callVision?: typeof callVision;
}

export interface ExistingCapture {
  /** Echoed into JudgeResult.url_input for traceability. */
  url_input?: string;
  /** Where the page actually landed. */
  url_final: string;
  title: string;
  /** Path to a screenshot.png on disk. judge re-reads it. */
  screenshot_path: string;
  /** SeeDom-shaped DOM summary, optional. */
  dom?: SeeResult["dom"];
  /** SeeConsole-shaped errors, optional. */
  console?: SeeResult["console"];
  /** When the capture was taken. */
  loaded_at?: string;
}

export type JudgeResult = JudgeResultShape;

// ─────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────

export const DEFAULT_JUDGE_PERSONA_ID = "judge-default-desktop";
export const DEFAULT_JUDGE_MODEL: string = DEFAULT_MODELS.critic;
export const DEFAULT_RUBRICS: JudgeRubricKind[] = ["aesthetic"];

export function defaultJudgeArtifactsRoot(): string {
  const envDir = process.env.AUDIT_JUDGES_DIR;
  if (envDir && envDir.length > 0) return envDir;
  return path.join(pixelcheckHome(), "judges");
}

function makeRunDir(root: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  const dir = path.join(root, `${ts}-${rand}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ─────────────────────────────────────────────────────────────
// Rubric assembly
// ─────────────────────────────────────────────────────────────

/**
 * Build the criteria list for a given options object. Order matters for
 * verdict join stability — rubrics are processed in the order the caller
 * supplied them, with custom criteria appended last.
 *
 * Throws if no criteria would be produced (no rubric and no custom
 * criteria), since a rubric-less judge is meaningless.
 */
export function resolveCriteria(opts: {
  rubrics?: JudgeRubricKind[];
  customCriteria?: Array<Omit<JudgeCriterionSpec, "kind">>;
}): { criteria: JudgeCriterionSpec[]; rubrics: JudgeRubricKind[] } {
  const rubrics: JudgeRubricKind[] = [];
  const criteria: JudgeCriterionSpec[] = [];
  const seen = new Set<string>();

  for (const r of opts.rubrics ?? DEFAULT_RUBRICS) {
    if (rubrics.includes(r)) continue; // dedupe rubric kinds
    if (r === "aesthetic") {
      rubrics.push(r);
      for (const c of AESTHETIC_CRITERIA) pushUnique(c);
    } else if (r === "dark_pattern") {
      rubrics.push(r);
      for (const c of DARK_PATTERN_CRITERIA) pushUnique(c);
    } else if (r === "custom") {
      // `custom` standalone has no built-in criteria; it's a marker that
      // the caller's customCriteria are present. We still record it.
      rubrics.push(r);
    }
  }

  if (opts.customCriteria && opts.customCriteria.length > 0) {
    if (!rubrics.includes("custom")) rubrics.push("custom");
    for (const c of opts.customCriteria) {
      pushUnique({ ...c, kind: "custom" });
    }
  }

  if (criteria.length === 0) {
    throw new Error(
      "judge: no criteria — supply at least one built-in rubric or a custom criterion",
    );
  }

  return { criteria, rubrics };

  function pushUnique(c: JudgeCriterionSpec): void {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    criteria.push(c);
  }
}

// ─────────────────────────────────────────────────────────────
// Prompt construction
// ─────────────────────────────────────────────────────────────

export function buildJudgeSystemPrompt(criteria: JudgeCriterionSpec[]): string {
  const criterionLines = criteria
    .map(
      (c) =>
        `  - id: ${c.id}\n    label: ${c.label}\n    kind: ${c.kind}\n    rubric: ${c.description}`,
    )
    .join("\n");

  return `You are a senior product designer and UX researcher conducting a structured page audit.

You will be given:
- A screenshot of one web page.
- A rubric of criteria to score, each with a stable id, a human label, and a one-sentence rubric describing what the score means.

For EACH criterion in the rubric, return a verdict object with:
- criterion_id: the exact id from the rubric (snake_case, never paraphrased)
- score: a number 0..10. 10 = excellent on this criterion. For dark-pattern criteria, 10 = no dark pattern detected, 0 = blatant dark pattern.
- rationale: ONE sentence grounded in observed evidence. Cite what you see, not what is typical.
- evidence: array of short quoted strings or visual cues you used. May be empty if the verdict is purely visual.

Also return findings — severity-graded issues with locations:
- severity: "critical" | "high" | "medium" | "low"
- criterion_id: the rubric id this finding ties to, or null if it cuts across criteria
- description: ONE sentence describing the issue
- location: a physical area on the screen (e.g. "footer column 2", "hero CTA", "below-the-fold pricing card 3")
- recommendation: ONE sentence actionable fix

CRITICAL ANTI-HALLUCINATION RULES:
- ONLY report text you can ACTUALLY READ in the screenshot. Never guess, never fabricate "what a typical SaaS landing page would have", never list strings unless you literally see those exact characters rendered.
- Quote rendered text character for character in evidence. Do not normalize, lowercase, or paraphrase.
- "location" must describe a physical area you can see, NOT an inferred section name from training data.
- If a region is too small/blurry to read, say so in your rationale rather than fabricating contents.
- The cost of one missed issue is far less than the cost of one fabricated string.

You MUST return a single valid JSON object with this exact shape:
{
  "verdicts": [
    { "criterion_id": "...", "score": 0..10, "rationale": "...", "evidence": ["...", "..."] }
  ],
  "findings": [
    { "severity": "...", "criterion_id": "..."|null, "description": "...", "location": "...", "recommendation": "..." }
  ],
  "summary": "..."  // optional, one or two sentences describing the dominant story (most important wins/losses)
}

Rubric to score:
${criterionLines}

Return ONLY the JSON. No prose, no code fences. Limit findings to 10 most important.`;
}

export function buildJudgeUserPrompt(
  criteria: JudgeCriterionSpec[],
  multiImage = false,
): string {
  const ids = criteria.map((c) => c.id).join(", ");
  const target = multiImage ? "page" : "screenshot";
  const multiNote = multiImage
    ? `

This page is too tall to capture in one legible image, so it is provided as MULTIPLE images: the FIRST image is a low-resolution full-page thumbnail for macro context (layout / where sections are) — do NOT read fine text from it. The REMAINING images are vertical slices (top → bottom, each overlapping the next by about 20%) that together cover the whole page — read exact text only from these. On a very tall page the slices are scaled down; where text is too small to read, say so instead of guessing. Together they are one continuous page; score it as a whole and do not double-count content that appears in the overlap between slices.`
    : "";

  return `Score the ${target} on these criteria: ${ids}.${multiNote}

Return JSON only, matching the schema in the system prompt. The verdicts array MUST contain exactly one entry per criterion above (do not skip any). Use the exact criterion_id strings.`;
}

// ─────────────────────────────────────────────────────────────
// Primitive
// ─────────────────────────────────────────────────────────────

/**
 * Build the cache-key inputs for a `judge` call. When the caller
 * supplies a pre-captured screenshot the screenshot path's contents
 * hash IS the cache discriminator (different screenshot bytes →
 * different verdict), so we hash the file contents as part of the key.
 * For the URL path the URL itself is enough.
 */
function judgeCacheKeyInputs(opts: JudgeOptions): unknown {
  const persona = opts.persona ?? {};
  const captureFingerprint = opts.capture
    ? {
        url_final: opts.capture.url_final,
        screenshot_sha256: hashScreenshotPath(opts.capture.screenshot_path),
      }
    : undefined;
  return {
    url: opts.url,
    capture: captureFingerprint,
    rubrics: opts.rubrics ?? DEFAULT_RUBRICS,
    custom_criteria: opts.customCriteria ?? [],
    waitFor: opts.waitFor ?? DEFAULT_WAIT_CACHE_KEY,
    fullPage: opts.fullPage,
    includeDom: opts.includeDom,
    includeConsole: opts.includeConsole,
    viewport: opts.viewport ?? persona.viewport,
    locale: persona.locale,
    timezone: persona.timezone,
    user_agent: persona.user_agent,
    // The page loads at this speed, so a result at another speed is not this one.
    network_profile: persona.network_profile,
    persona_id: persona.id,
    model: opts.model ?? DEFAULT_JUDGE_MODEL,
  };
}

function hashScreenshotPath(p: string): string {
  try {
    const buf = readScreenshotFile(p);
    return crypto.createHash("sha256").update(buf).digest("hex");
  } catch {
    // If the file isn't readable here, the compute path will surface the
    // real error with a better message. Use the raw path so the key still
    // varies between distinct paths.
    return `path:${p}`;
  }
}

export async function judge(opts: JudgeOptions): Promise<JudgeResult> {
  return withResultCache<JudgeResult>({
    primitive: "judge",
    cacheKeyInputs: judgeCacheKeyInputs(opts),
    cacheEnabled: cacheEnabledFor(opts.cache, opts.url),
    cacheBust: opts.cacheBust,
    ttlMs: opts.cacheTtlMs,
    compute: () => computeJudge(opts),
  });
}

/** The page a judgment is about, and what it is judged by. */
export interface JudgeSubject {
  criteria: JudgeCriterionSpec[];
  rubrics: JudgeRubricKind[];
  url_input: string;
  url_final: string;
  title: string;
  loaded_at: string;
  dom: JudgeResult["dom"];
  console: JudgeResult["console"];
  screenshot: JudgeResult["screenshot"];
  page_problem?: PageProblem;
  /** Its page was still changing when it was captured. */
  may_still_be_loading?: true;
  persona_id: string;
  artifacts_dir: string;
}

/** What came of judging a {@link JudgeSubject}. */
export interface JudgeOutcome {
  /** Set when the judgment failed. */
  error?: string;
  verdicts: JudgeVerdict[];
  findings: JudgeFinding[];
  summary: string | null;
  /** The criteria the AI judging could not decide. */
  notScored?: NotScored[];
  model: string;
  costUsd: number;
  durationMs: number;
}

/** The subject of a call, before its page was captured, with a folder for its files. */
export function judgeSubject(opts: JudgeOptions): JudgeSubject {
  if (!opts.url && !opts.capture) {
    throw new Error("judge: either `url` or `capture` is required");
  }
  const { criteria, rubrics } = resolveCriteria(opts);
  const artifactsRoot = opts.artifactsRoot ?? defaultJudgeArtifactsRoot();
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
  const { capture } = opts;
  const urlInput = capture?.url_input ?? opts.url ?? "";
  return {
    criteria,
    rubrics,
    url_input: urlInput,
    url_final: capture?.url_final ?? urlInput,
    title: capture?.title ?? "",
    loaded_at: capture?.loaded_at ?? new Date().toISOString(),
    dom: capture?.dom ?? null,
    console: capture?.console ?? null,
    screenshot: null,
    persona_id: opts.persona?.id ?? DEFAULT_JUDGE_PERSONA_ID,
    artifacts_dir: makeRunDir(artifactsRoot),
  };
}

/** Open the page, or read the capture the call gave, into `subject`. Throws when there is no usable screenshot. */
export async function captureSubject(
  subject: JudgeSubject,
  opts: JudgeOptions,
): Promise<{ screenshot: Buffer; costUsd: number }> {
  if (opts.capture) {
    // Re-read the existing screenshot. judge does not reproduce the
    // capture; it reads the file only when it is a PNG, JPEG or WebP
    // image, since the path comes from the caller.
    const screenshot = readScreenshotFile(opts.capture.screenshot_path);
    subject.screenshot = {
      path: opts.capture.screenshot_path,
      sha256: crypto.createHash("sha256").update(screenshot).digest("hex"),
      bytes: screenshot.length,
    };
    return { screenshot, costUsd: 0 };
  }
  const seeOpts: SeeOptions = {
    url: opts.url!,
    persona: opts.persona,
    waitFor: opts.waitFor,
    viewport: opts.viewport,
    fullPage: opts.fullPage,
    includeDom: opts.includeDom,
    includeConsole: opts.includeConsole,
    timeoutMs: opts.timeoutMs,
    headless: opts.headless,
    artifactsRoot: subject.artifacts_dir,
  };
  const captured: SeeResult = await (opts._see ?? see)(seeOpts);
  if (captured.status !== "ok") {
    throw new Error(captured.error ?? "see failed during judge capture");
  }
  const { url_input, url_final, title, loaded_at, dom, console: consoleSection } = captured;
  Object.assign(subject, { url_input, url_final, title, loaded_at, dom, console: consoleSection });
  if (!captured.screenshot) {
    throw new Error("judge: no screenshot available — capture failed or path missing");
  }
  subject.screenshot = captured.screenshot;
  subject.page_problem = captured.page_problem;
  if (captured.may_still_be_loading) subject.may_still_be_loading = true;
  return {
    screenshot: fs.readFileSync(captured.screenshot.path),
    // see's own per-call cost (typically 0 here since no goal is set).
    costUsd: captured.cost_usd,
  };
}

/** The result of judging `subject`, also written to `judge.json` in its folder. */
export function judgeResult(subject: JudgeSubject, outcome: JudgeOutcome): JudgeResult {
  const { criteria, rubrics, artifacts_dir: runDir } = subject;
  const { error, verdicts, findings, model, costUsd, durationMs } = outcome;
  const notScored = outcome.notScored ?? [];
  // No overall score is given for a partial judgment: counting a missing
  // criterion as 0 understates the page, and averaging only the scored
  // ones lets a model that skips a weak criterion overstate it. A criterion
  // the judge said it could not decide, with its reason, is another matter:
  // the score is the mean of the others. The summary names both.
  const overall = computeOverallScore(verdicts, criteria.length - notScored.length);
  let { summary } = outcome;
  if (error === undefined) {
    const missing = unscoredCriteria(verdicts, criteria);
    if (missing.length > 0) {
      const note = `Not scored: ${missing.join(", ")}.`;
      summary = summary ? `${note} ${summary}` : note;
    }
    const tricks = overall === null ? [] : darkPatternsFound(verdicts, criteria);
    if (tricks.length > 0) {
      const note = `The overall score is an average and does not show how bad the worst is: ${tricks.map((v) => `${v.criterion_id} ${v.score}`).join(", ")} of 10.`;
      summary = summary ? `${note} ${summary}` : note;
    }
  }

  // ADR-034: judge IS visual scoring, so always emit a normalized
  // mirror under `diagnostics.visual` so consumers reading any primitive
  // get a uniform shape. On error (`status === "error"` and verdicts
  // empty) we emit a `scored: false / vision_error` envelope.
  const diagnostics: JudgeResult["diagnostics"] = {
    collected_at: "always",
    visual:
      error === undefined
        ? buildVisualScoring({
            // costUsd is best-effort: it includes any nested capture cost.
            raw: { verdicts, findings, summary, costUsd },
            criteria,
            notScored,
            rubrics,
            model,
            durationMs,
          })
        : {
            scored: false,
            skip_reason: "vision_error",
            rubrics,
            verdicts: [],
            findings: [],
            overall_score: null,
            summary: null,
            model,
            cost_usd: 0,
            duration_ms: durationMs,
          },
  };

  const result: JudgeResult = {
    schema_version: RESULT_SCHEMA_VERSION,
    url_input: subject.url_input,
    url_final: subject.url_final,
    title: subject.title,
    loaded_at: subject.loaded_at,
    status: error === undefined ? "ok" : "error",
    error,
    rubrics,
    criteria,
    verdicts,
    findings,
    ...(notScored.length > 0 ? { not_scored: notScored } : {}),
    overall_score: overall,
    summary,
    dom: subject.dom,
    console: subject.console,
    screenshot: subject.screenshot,
    ...(subject.page_problem ? { page_problem: subject.page_problem } : {}),
    ...(subject.may_still_be_loading ? { may_still_be_loading: true } : {}),
    persona_id: subject.persona_id,
    artifacts_dir: runDir,
    model,
    cost_usd: costUsd,
    duration_ms: durationMs,
    diagnostics,
  };

  // Write a JSON sidecar so the result is reproducible without re-running.
  try {
    fs.writeFileSync(
      path.join(runDir, "judge.json"),
      JSON.stringify(result, null, 2) + "\n",
      "utf8",
    );
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "judge: failed to write judge.json sidecar",
    );
  }

  return result;
}

async function computeJudge(opts: JudgeOptions): Promise<JudgeResult> {
  const t0 = Date.now();
  const model = opts.model ?? DEFAULT_JUDGE_MODEL;
  const subject = judgeSubject(opts);
  let costUsd = 0;
  let judged: Pick<JudgeOutcome, "error" | "verdicts" | "findings" | "summary">;
  try {
    const captured = await captureSubject(subject, opts);
    costUsd += captured.costUsd;
    const visionResult = await runJudgeVision({
      criteria: subject.criteria,
      buf: captured.screenshot,
      model,
      callVisionImpl: opts._callVision ?? callVision,
    });
    costUsd += visionResult.costUsd;
    judged = visionResult;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    // The call was made and paid for even though its reply was unusable.
    if (err instanceof JudgeReplyError) costUsd += err.costUsd;
    log.warn(
      { err: error, url: opts.url, runDir: subject.artifacts_dir },
      "judge: failed",
    );
    judged = { error, verdicts: [], findings: [], summary: null };
  }
  const { error, verdicts, findings, summary } = judged;
  return judgeResult(subject, { error, verdicts, findings, summary, model, costUsd, durationMs: Date.now() - t0 });
}

// ─────────────────────────────────────────────────────────────
// Judged by the AI that called the tool
// ─────────────────────────────────────────────────────────────

/** What a judge call without a model keeps until its answer comes. */
export interface JudgeMaterial extends BaseMaterial {
  subject: JudgeSubject;
  answer_format: Schema;
  durationMs: number;
}

/** What an answer to a judge request looks like. */
function judgeAnswerFormat(criteria: JudgeCriterionSpec[]): Schema {
  return {
    type: "object",
    required: ["verdicts"],
    properties: {
      verdicts: { type: "array", items: criterionEntryFormat(criteria, ["score"]) },
      findings: { type: "array", items: judgeFindingFormat(criteria) },
      summary: { type: "string" },
    },
  };
}

/**
 * Capture the page and return what the calling AI needs to judge it.
 * Calls no model. When the page cannot be captured, returns the same
 * error result as {@link judge}.
 */
export async function requestJudge(opts: JudgeOptions): Promise<JudgementRequest | JudgeResult> {
  const t0 = Date.now();
  const subject = judgeSubject(opts);
  const { criteria } = subject;
  try {
    const { screenshot } = await captureSubject(subject, opts);
    const images = await writeImageParts(screenshot, subject.artifacts_dir);
    const answerFormat = judgeAnswerFormat(criteria);
    const material: JudgeMaterial = { subject, images, answer_format: answerFormat, durationMs: Date.now() - t0 };
    return requestJudgement("judge", material, criteria, {
      how_to_answer: [
        lookAtImages("judge", images),
        "Score every criterion from 0 to 10; 10 is best, and for a dark pattern it means there is none. Give each a one-sentence rationale, with what you saw as evidence.",
        ...(criteria.some(mayAnswerCannotTell) ? [CANNOT_TELL_RULE] : []),
        READING_RULES,
        "List the problems worth fixing as findings, at most 10.",
        sendAnswer("judge", "to get the scores checked, averaged and saved"),
      ].join(" "),
      answer_format: answerFormat,
      url_final: subject.url_final,
      title: subject.title,
      ...(subject.may_still_be_loading ? { may_still_be_loading: true } : {}),
      ...(subject.page_problem ? { page_problem: subject.page_problem } : {}),
      artifacts_dir: subject.artifacts_dir,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn({ err: error, url: opts.url, runDir: subject.artifacts_dir }, "judge: could not capture the page to be judged");
    return judgeResult(subject, {
      error,
      verdicts: [],
      findings: [],
      summary: null,
      model: CALLER_MODEL,
      costUsd: 0,
      durationMs: Date.now() - t0,
    });
  }
}

/**
 * The result of the judgement `material` with the calling AI's `answer`.
 * Throws `AnswerError`, and writes nothing, when the answer cannot be used.
 */
export function answerJudge(material: JudgeMaterial, answer: unknown): JudgeResult {
  const { subject } = material;
  const { verdicts, findings, summary } = checkedAnswer("judge", answer, material.answer_format, (a) =>
    criterionProblems(a, "verdicts", subject.criteria, ["score"]),
  );
  return judgeResult(subject, {
    verdicts: verdictsIn(verdicts, subject.criteria),
    findings: judgeFindingsIn(findings),
    summary: typeof summary === "string" && summary !== "" ? summary : null,
    notScored: notScoredIn(verdicts),
    model: CALLER_MODEL,
    costUsd: 0,
    durationMs: material.durationMs,
  });
}

// ─────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────

export interface JudgeVisionRaw {
  verdicts: JudgeVerdict[];
  findings: JudgeFinding[];
  summary: string | null;
  costUsd: number;
  raw: VisionResponse;
}

export async function runJudgeVision(args: {
  criteria: JudgeCriterionSpec[];
  buf: Buffer;
  model: string;
  callVisionImpl: typeof callVision;
}): Promise<JudgeVisionRaw> {
  // Tall full-page screenshots exceed Anthropic's 8000 px hard limit (400) and,
  // even when downscaled to fit, lose the text legibility rubric scoring needs.
  // compressForVisionMulti returns a macro thumbnail + native-resolution slices
  // for tall pages, or a single image for normal ones.
  const compressed = await compressForVisionMulti(args.buf);
  const multiImage = compressed.length > 1;
  const systemPrompt = buildJudgeSystemPrompt(args.criteria);
  const userPrompt = buildJudgeUserPrompt(args.criteria, multiImage);

  const resp = await args.callVisionImpl({
    model: args.model,
    systemPrompt,
    userPrompt,
    images: compressed.map((c) => ({
      base64: c.base64,
      mediaType: c.mediaType,
    })),
    maxTokens: 4096,
  });

  if (resp.noAnswer) throw new JudgeReplyError(`The vision model gave no judgment. ${resp.noAnswer}`, resp.costUsd);

  // A reply that cannot be read says nothing about the page: the judgment
  // failed. It is not reported as a finding, which a caller reads as a
  // problem on the page.
  let parsed: unknown;
  try {
    parsed = extractJson(resp.text);
  } catch (err) {
    throw new JudgeReplyError(
      `The vision model's reply could not be read as JSON (${
        err instanceof Error ? err.message : String(err)
      }). Re-run with cache_bust=true; if it repeats, the model is not following the judge prompt.`,
      resp.costUsd,
      { cause: err },
    );
  }

  const out = parseJudgeRawJson(parsed, args.criteria, resp);
  if (out.verdicts.length === 0) {
    throw new JudgeReplyError(
      "The vision model's reply has no usable score: each verdict needs a known criterion_id and a score from 0 to 10. Re-run with cache_bust=true.",
      resp.costUsd,
    );
  }
  return out;
}

/** A judge reply that could not be scored. Carries the cost of the call. */
export class JudgeReplyError extends Error {
  constructor(
    message: string,
    readonly costUsd: number,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "JudgeReplyError";
  }
}


/**
 * Defensive parse: take the raw JSON the model emitted and coerce it
 * into shape, dropping fields that don't match the rubric ids and
 * normalising scores into 0..10.
 */
export function parseJudgeRawJson(
  raw: unknown,
  criteria: JudgeCriterionSpec[],
  resp: VisionResponse,
): JudgeVisionRaw {
  const obj = (raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  const verdictsIn = Array.isArray(obj.verdicts) ? (obj.verdicts as unknown[]) : [];
  const findingsIn = Array.isArray(obj.findings) ? (obj.findings as unknown[]) : [];
  const summary =
    typeof obj.summary === "string" && obj.summary.length > 0 ? obj.summary : null;

  const allowedIds = new Set(criteria.map((c) => c.id));
  const verdicts: JudgeVerdict[] = [];
  const seen = new Set<string>();
  for (const v of verdictsIn) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const id = typeof o.criterion_id === "string" ? o.criterion_id : "";
    // The first verdict for a criterion counts; a repeat cannot stand in
    // for a criterion the model left out.
    if (!allowedIds.has(id) || seen.has(id)) continue;
    // A score must be a number on the 0–10 scale. `null` (could not
    // judge) is not 0, and 75 is another scale, not 10.
    const score =
      typeof o.score === "number"
        ? o.score
        : typeof o.score === "string" && o.score.trim() !== ""
          ? Number(o.score)
          : NaN;
    if (!Number.isFinite(score) || score < 0 || score > 10) continue;
    seen.add(id);
    verdicts.push({
      criterion_id: id,
      score,
      rationale: typeof o.rationale === "string" ? o.rationale : "",
      evidence: Array.isArray(o.evidence)
        ? (o.evidence as unknown[]).filter((e): e is string => typeof e === "string")
        : [],
    });
  }

  const allowedSeverities = new Set(["critical", "high", "medium", "low"]);
  const findings: JudgeFinding[] = [];
  for (const f of findingsIn) {
    if (!f || typeof f !== "object") continue;
    const o = f as Record<string, unknown>;
    const sev = typeof o.severity === "string" ? o.severity : "";
    if (!allowedSeverities.has(sev)) continue;
    const cidRaw = o.criterion_id;
    const cid = typeof cidRaw === "string" && allowedIds.has(cidRaw) ? cidRaw : null;
    findings.push({
      severity: sev as JudgeFinding["severity"],
      criterion_id: cid,
      description: typeof o.description === "string" ? o.description : "",
      location: typeof o.location === "string" && o.location.length > 0 ? o.location : undefined,
      recommendation: typeof o.recommendation === "string" ? o.recommendation : "",
    });
  }

  return {
    verdicts,
    findings,
    summary,
    costUsd: resp.costUsd,
    raw: resp,
  };
}

/**
 * Mean verdict score, scaled to the FULL rubric.
 *
 * `criteriaCount` is how many criteria were supposed to be scored. The model
 * sometimes omits a criterion's verdict (often a low-scoring one); averaging
 * only over the verdicts it *did* return spuriously raises the overall score.
 * Dividing by the expected criteria count instead treats a missing verdict as
 * an implicit 0 — incomplete judgment can never inflate the score, only drag
 * it down. Omit `criteriaCount` (or pass 0) to
 * keep the legacy "average over present verdicts" behavior.
 */
export function computeOverallScore(
  verdicts: JudgeVerdict[],
  criteriaCount = 0,
): number | null {
  if (verdicts.length === 0) return null;
  const scored = new Set(verdicts.map((v) => v.criterion_id)).size;
  if (criteriaCount > 0 && scored < criteriaCount) return null;
  const sum = verdicts.reduce((acc, v) => acc + v.score, 0);
  return Number((sum / verdicts.length).toFixed(2));
}

/** A dark pattern scored below this is there: 10 is none, 0 the worst. */
const DARK_PATTERN_FOUND_BELOW = 5;

/** The dark patterns that were found, the worst first. One is enough to mislead a visitor, however well the page does on the others. */
function darkPatternsFound(verdicts: JudgeVerdict[], criteria: JudgeCriterionSpec[]): JudgeVerdict[] {
  const patterns = new Set(criteria.filter((c) => c.kind === "dark_pattern").map((c) => c.id));
  return verdicts.filter((v) => patterns.has(v.criterion_id) && v.score < DARK_PATTERN_FOUND_BELOW).sort((a, b) => a.score - b.score);
}

/** The ids of the criteria no verdict scored, in rubric order. */
export function unscoredCriteria(verdicts: JudgeVerdict[], criteria: JudgeCriterionSpec[]): string[] {
  const scored = new Set(verdicts.map((v) => v.criterion_id));
  return criteria.filter((c) => !scored.has(c.id)).map((c) => c.id);
}
