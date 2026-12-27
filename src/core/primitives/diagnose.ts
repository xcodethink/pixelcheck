/**
 * `diagnose` primitive (ADR-034) — holistic page-health diagnosis.
 *
 * Where `judge` answers "score this page against a rubric" and `compare`
 * answers "which of A vs B is better", `diagnose` answers
 *
 *     "what is wrong with this page, why, and how should it be fixed".
 *
 * Pipeline:
 *   1. Run `see({ url, visualScoring: 'eager' })` — captures the page,
 *      whitebox / performance / visual diagnostics, and a screenshot.
 *   2. Serialise every diagnostics dimension into a vision-call prompt
 *      ("Network: 47 requests, 2 failed (https://api.x.com/... 503)
 *      | Performance: LCP=4200ms (poor) | Visual: aesthetic score 5.5,
 *      contrast finding flagged | ...").
 *   3. One vision call (Claude Sonnet by default) reads the prompt +
 *      screenshot and emits structured findings: severity / dimension /
 *      title / description / root_cause / recommendation / confidence /
 *      evidence_refs / standards_mapping.
 *   4. Compose the final commercial-grade report:
 *      - executive_summary (≤ 3 sentences)
 *      - overall_health_score (0..100, severity-weighted)
 *      - dimension_scores (per-dimension drill-down)
 *      - findings_by_dimension (index for grouped rendering)
 *      - findings sorted severity desc, confidence desc
 *
 * Anti-hallucination contract: every finding (severity != 'low') MUST
 * cite at least one `evidence_ref` pointing at a real diagnostics field.
 * The post-parse validator drops findings that violate this rule rather
 * than emit a fabricated diagnosis.
 *
 * Without a model, `requestDiagnose` returns the page, what was measured of
 * it and the visual criteria for the AI that called, and `answerDiagnose`
 * scores its answer by the same rules.
 *
 * Cost: 1 LLM cost from `see` (only if `goal` was set, typically 0)
 *     + 1 vision call for visual scoring (visualScoring='eager')
 *     + 1 vision call for the diagnosis itself
 *     ≈ $0.02-0.04 per call. Documented in ToolDefinition cost band.
 *
 * Test seams: `_see` (replace upstream capture) + `_callVision` (stub
 * the diagnosis vision call). Production callers never set these.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { pixelcheckHome } from "../home-dir.js";
import { getLogger } from "../logger.js";
import { DEFAULT_MODELS } from "../models.js";
import type { PageProblem } from "../block-page.js";
import type { PerformanceSignal } from "../../agent/signals/performance.js";
import { fenceUntrusted, UNTRUSTED_CONTENT_RULES } from "../../agent/untrusted-content.js";
import { urlForModel } from "../model-text.js";
import { callVision, extractJson } from "../llm.js";
import { compressForVisionMulti, MULTI_IMAGE_PROMPT_NOTE } from "../image.js";
import {
  RESULT_SCHEMA_VERSION,
  type DiagnoseDimension,
  type DiagnoseFinding,
  type DiagnoseDimensionScore,
  type DiagnoseResultShape,
  type DiagnoseSeverity,
  type EvidenceRef,
  type JudgementRequest,
  type StandardsReference,
} from "../result-schema.js";
import type { Schema } from "../schema-problems.js";
import {
  AnswerError,
  CANNOT_TELL_RULE,
  checkedAnswer,
  criterionEntryFormat,
  criterionProblems,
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
import { buildVisualScoring } from "../visual-collector.js";
import { resolveCriteria } from "./judge.js";
import { cacheEnabledFor, withResultCache } from "../result-cache.js";
import { throwIfCallCancelled } from "../call-scope.js";
import { reportProgress } from "../jobs/progress.js";
import {
  lcpBreakdown,
  middleLoad,
  readLoadTimings,
  type LcpBreakdown,
  type LcpPart,
  type LoadTimings,
} from "../lcp-breakdown.js";
import {
  see,
  type SeeOptions,
  type SeePersonaHints,
  type SeeResult,
  type WaitFor,
} from "./see.js";
import type { JudgeRubricKind, JudgeCriterionSpec } from "../result-schema.js";
import { DEFAULT_WAIT_CACHE_KEY } from "../page-settle.js";

const log = getLogger("primitive.diagnose");

// ─────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────

export interface DiagnoseOptions {
  /** Target URL. Required. */
  url: string;
  /** Persona-shaped hints forwarded to upstream see. */
  persona?: SeePersonaHints;
  /** Page wait strategy after navigation. Default: `see`'s default (the
   *  `load` event, then up to 3 s for the page to settle). */
  waitFor?: WaitFor;
  /** Override viewport. Default: persona viewport, else 1280x800. */
  viewport?: { width: number; height: number };
  /** Per-navigation timeout ms. Default 30000. */
  timeoutMs?: number;
  /** Run headless. Default true. */
  headless?: boolean;
  /**
   * How many times the page is loaded to time it, 1 to 5. Default 3; fewer
   * when it loads slowly. The first load is the one that is looked at.
   */
  loads?: number;
  /** Where to write per-call artifacts. Default `$AUDIT_DIAGNOSE_DIR`
   *  or `~/.pixelcheck/diagnoses/`. */
  artifactsRoot?: string;
  /** Diagnosis vision model id. Default `DEFAULT_DIAGNOSE_MODEL`. */
  model?: string;
  /** Visual rubrics for the upstream visualScoring='eager' call. */
  visualRubrics?: JudgeRubricKind[];
  /** Caller-supplied custom criteria forwarded to visual scoring. */
  visualCustomCriteria?: Array<Omit<JudgeCriterionSpec, "kind">>;
  /** Vision model used for visual scoring. Default same as `model`. */
  visualModel?: string;

  /**
   * Result cache. Default on, except that localhost and private network
   * addresses are not cached unless this is `true`.
   */
  cache?: boolean;
  cacheBust?: boolean;
  cacheTtlMs?: number;

  /** Test seams. */
  _see?: typeof see;
  _callVision?: typeof callVision;
}

export type DiagnoseResult = DiagnoseResultShape;

// ─────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────

export const DEFAULT_DIAGNOSE_PERSONA_ID = "diagnose-default-desktop";
export const DEFAULT_DIAGNOSE_MODEL: string = DEFAULT_MODELS.critic;
const DEFAULT_LOADS = 3;
const MAX_LOADS = 5;
/** The loads after the first may take this long together; a tool call that waits longer may time out at its client. */
const MORE_LOADS_LIMIT_MS = 20_000;

export function defaultDiagnoseArtifactsRoot(): string {
  const envDir = process.env.AUDIT_DIAGNOSE_DIR;
  if (envDir && envDir.length > 0) return envDir;
  return path.join(pixelcheckHome(), "diagnoses");
}

function makeRunDir(root: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  const dir = path.join(root, `${ts}-${rand}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ─────────────────────────────────────────────────────────────
// Diagnostics → prompt serialisation
// ─────────────────────────────────────────────────────────────

/**
 * Render the diagnostics envelope into a compact, deterministic string
 * the vision model can read. We intentionally include EVERY dimension
 * (even when empty / null) so the model knows "we looked, here's nothing"
 * vs "we didn't look at all" — both branches inform the diagnosis.
 *
 * Each line uses a stable JSON-pointer-style label so the model can
 * cite back into `evidence_refs[].path`.
 */
export function serializeDiagnosticsForPrompt(
  diagnostics: SeeResult["diagnostics"] | undefined,
): string {
  if (!diagnostics) return "(no diagnostics envelope — upstream capture did not attach collectors)";
  const lines: string[] = [];

  // Performance
  const perf = diagnostics.performance;
  if (perf) {
    lines.push("# performance");
    lines.push(`/diagnostics/performance/lcp_ms = ${fmtN(perf.lcp_ms)}  (Core Web Vitals: good ≤ 2500, needs improvement ≤ 4000, poor > 4000)`);
    lines.push(`/diagnostics/performance/cls = ${fmtN(perf.cls)}  (good ≤ 0.1, needs improvement ≤ 0.25, poor > 0.25)`);
    lines.push(`/diagnostics/performance/inp_ms = ${fmtN(perf.inp_ms)}  (good ≤ 200, needs improvement ≤ 500, poor > 500)`);
    lines.push(`/diagnostics/performance/fcp_ms = ${fmtN(perf.fcp_ms)}  (good ≤ 1800)`);
    lines.push(`/diagnostics/performance/ttfb_ms = ${fmtN(perf.ttfb_ms)}  (good ≤ 800)`);
    lines.push(`/diagnostics/performance/dom_content_loaded_ms = ${fmtN(perf.dom_content_loaded_ms)}`);
    lines.push(`/diagnostics/performance/load_ms = ${fmtN(perf.load_ms)}`);
    lines.push(`/diagnostics/performance/transfer_bytes = ${perf.transfer_bytes}`);
    lines.push(`/diagnostics/performance/resources/total = ${perf.resources.total}`);
    if (perf.lcp_breakdown) lines.push(...lcpBreakdownLines(perf.lcp_breakdown));
    lines.push("");
  } else {
    lines.push("# performance: (collector did not run)\n");
  }

  // Network (whitebox)
  const net = diagnostics.network;
  if (net) {
    lines.push("# network (whitebox)");
    lines.push(`/diagnostics/network/request_count = ${net.request_count}`);
    lines.push(`/diagnostics/network/failure_count = ${net.failure_count}  (requests that got no answer)`);
    // A missing image or a broken API is answered, with an error status.
    const errors = net.requests.flatMap((r, i) => (r.status !== null && r.status >= 400 ? [{ i, ...r }] : []));
    if (errors.length > 0) {
      lines.push(`/diagnostics/network/requests answered with a status of 400 or above: ${errors.length}${errors.length > 10 ? " (first 10)" : ""}`);
      for (const { i, status, method, url } of errors.slice(0, 10)) {
        lines.push(`/diagnostics/network/requests/${i}/status = ${status}  (${method} ${url})`);
      }
    }
    if (net.failures.length > 0) {
      lines.push(`/diagnostics/network/failures (first 10):`);
      for (const f of net.failures.slice(0, 10)) {
        lines.push(`  - ${f.method} ${f.url} → ${f.error_text}`);
      }
    }
    lines.push("");
  }

  // Popups (whitebox)
  const popups = diagnostics.popups ?? [];
  if (popups.length > 0) {
    lines.push("# popups (whitebox)");
    for (const p of popups) {
      lines.push(
        `/diagnostics/popups/${p.index} = ${p.closed ? "closed" : "open"} | url=${p.url || "(none)"} | title=${JSON.stringify(p.title)}`,
      );
    }
    lines.push("");
  }

  // Cookies (whitebox) — counts only; values already redacted upstream
  const cookies = diagnostics.cookies ?? [];
  if (cookies.length > 0) {
    const httpOnly = cookies.filter((c) => c.http_only).length;
    const secure = cookies.filter((c) => c.secure).length;
    lines.push("# cookies (whitebox)");
    lines.push(`/diagnostics/cookies/count = ${cookies.length}`);
    lines.push(`/diagnostics/cookies/http_only_count = ${httpOnly}`);
    lines.push(`/diagnostics/cookies/secure_count = ${secure}`);
    lines.push("");
  }

  // Storage (whitebox)
  const storage = diagnostics.storage;
  if (storage) {
    lines.push("# storage (whitebox)");
    lines.push(`/diagnostics/storage/local_storage_keys = ${storage.local_storage_keys}`);
    lines.push(`/diagnostics/storage/session_storage_keys = ${storage.session_storage_keys}`);
    lines.push("");
  }

  // Visual
  const visual = diagnostics.visual;
  if (visual) {
    lines.push("# visual (rubric-based scoring)");
    lines.push(`/diagnostics/visual/scored = ${visual.scored}`);
    if (visual.scored) {
      lines.push(`/diagnostics/visual/overall_score = ${fmtN(visual.overall_score)}  (0..10 scale, higher better)`);
      lines.push(`/diagnostics/visual/rubrics = [${visual.rubrics.join(", ")}]`);
      for (const v of visual.verdicts) {
        lines.push(
          `/diagnostics/visual/verdicts/${v.criterion_id} = ${v.score}/10 | ${v.label} | ${v.rationale}`,
        );
      }
      for (const f of visual.findings) {
        lines.push(
          `/diagnostics/visual/findings = [${f.severity}] ${f.description}${f.location ? ` @ ${f.location}` : ""}`,
        );
      }
    } else {
      lines.push(`/diagnostics/visual/skip_reason = ${visual.skip_reason}`);
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}

function lcpBreakdownLines(lcp: LcpBreakdown): string[] {
  const at = "/diagnostics/performance/lcp_breakdown";
  const part = (name: LcpPart, what: string): string[] => {
    const ms = lcp[`${name}_ms`];
    return ms === undefined ? [] : [`${at}/${name}_ms = ${ms}  (${what})${lcp.slowest_part === name ? "  <- most of the LCP" : ""}`];
  };
  return [
    `${at}/lcp_ms_of_loads = [${lcp.lcp_ms_of_loads.join(", ")}]  (${lcp.note})`,
    ...(lcp.element ? [`${at}/element = ${JSON.stringify(lcp.element)}`] : []),
    ...(lcp.url ? [`${at}/url = ${lcp.url}`] : []),
    ...part("first_byte", "until the server's answer started"),
    ...part("load_delay", "until the element's file was asked for"),
    ...part("load_duration", "its download"),
    ...part("render_delay", "until the element was drawn"),
    ...(lcp.slow.length > 0 ? [`${at}/slow (what else may have held the page up):`] : []),
    ...lcp.slow.map((s) => `  - ${s.kind} ${s.ms} ms ${s.url}${s.blocks_rendering ? " (nothing is drawn until it has ended)" : ""}`),
  ];
}

function fmtN(v: number | null | undefined): string {
  if (v === null || v === undefined) return "null";
  return String(v);
}

// ─────────────────────────────────────────────────────────────
// Prompt construction
// ─────────────────────────────────────────────────────────────

const VALID_DIMENSIONS: DiagnoseDimension[] = [
  "performance",
  "visual",
  "whitebox",
  "security",
  "accessibility",
  "seo",
  "privacy",
  "cross_cutting",
];

const VALID_SEVERITIES: DiagnoseSeverity[] = ["critical", "high", "medium", "low"];

export function buildDiagnoseSystemPrompt(): string {
  return `You are a senior product-engineering auditor producing a commercial-grade page-health diagnosis. The audience is a CTO who needs to triage what to fix in the next sprint, plus the engineers who will fix it.

You are given:
  1. A screenshot of the page (full-page or viewport — use it for visual evidence).
  2. A diagnostics envelope summarising six observed dimensions (performance / network / popups / cookies / storage / visual scoring) with concrete numeric values and JSON-pointer paths to each field.

Your job is to emit a structured commercial-grade diagnosis.

# Output schema (single JSON object)

{
  "executive_summary": string (≤ 3 sentences, PM/CTO readable, dominant story only),
  "findings": [
    {
      "id": string (snake_case, stable across runs of the same issue, e.g. "lcp_above_poor_threshold"),
      "severity": "critical" | "high" | "medium" | "low",
      "dimension": "performance" | "visual" | "whitebox" | "security" | "accessibility" | "seo" | "privacy" | "cross_cutting",
      "title": string (one sentence),
      "description": string (2-5 sentences explaining the problem),
      "root_cause": string (1-3 sentences inferring why),
      "recommendation": string (1-3 sentences, concrete and actionable),
      "confidence": number 0..1 (your certainty this is a real defect, not a false positive),
      "evidence_refs": [
        { "path": "/diagnostics/...", "value": "...", "note": "optional one-sentence why this supports the finding" }
      ],
      "standards_mapping": [
        { "framework": "Core Web Vitals" | "WCAG 2.2" | "OWASP Top 10 2021" | "GDPR" | ... ,
          "id": "LCP" | "SC 1.4.3" | "A01:2021" | ... ,
          "url": "https://...",
          "label": "..." }
      ],
      "affected_location": string (optional, physical area on screen),
      "affected_url": string (optional, e.g. failing network request),
      "affected_selector": string (optional, CSS selector)
    }
  ]
}

# Anti-hallucination rules (MANDATORY — false positives are worse than misses)

1. EVERY finding with severity 'critical' / 'high' / 'medium' MUST include at least one \`evidence_refs\` entry pointing at a SPECIFIC diagnostics field path supplied in the input. If you cannot cite a path, drop the finding.
2. \`evidence_refs[].value\` must be the actual value from the input, character for character. Do NOT round or paraphrase.
3. Visual findings (dimension='visual') must reference paths like /diagnostics/visual/findings or /diagnostics/visual/verdicts/<id>. Performance findings must reference /diagnostics/performance/* paths. Etc.
4. Do NOT fabricate findings about dimensions whose collectors did not run. If /diagnostics/performance is "(collector did not run)", do NOT emit performance findings.
5. \`confidence\` calibration: 1.0 only when the diagnostics value clearly violates a published threshold (e.g. LCP > 4000 violates Core Web Vitals "poor"). Use 0.5-0.8 for inferred issues. Below 0.5 means you should probably drop the finding.
6. Map to industry standards whenever possible: Core Web Vitals (LCP/CLS/INP/FCP/TTFB), WCAG 2.2 (contrast, target size, focus), OWASP Top 10 2021 (auth, injection, broken access), GDPR (cookies / tracking).

# Severity calibration

- critical: production outage / blocked user / security or privacy breach
- high: severely degraded UX (> Core Web Vitals "poor" threshold, broken auth flow, contrast WCAG AA fail)
- medium: noticeable defect (Core Web Vitals "needs improvement", visual polish < 6/10)
- low: minor polish / nit

# Output discipline

- Limit findings to the 12 most important across all dimensions.
- Group similar issues (3 small contrast misses → 1 finding citing all locations).
- Order findings inside the array by severity desc then confidence desc.
- Return ONLY the JSON object. No prose, no code fences. Must parse cleanly.
${UNTRUSTED_CONTENT_RULES}`;
}

/**
 * The address, title and diagnostics come from the page (console messages,
 * failed request addresses, popup titles), so they go in fences the system
 * prompt's untrusted-content rules describe.
 */
export function buildDiagnoseUserPrompt(args: {
  urlFinal: string;
  title: string;
  diagnosticsBlock: string;
}): string {
  const page = fenceUntrusted("Page", `URL: ${urlForModel(args.urlFinal)}\nTitle: ${JSON.stringify(args.title)}`);
  const envelope = fenceUntrusted(
    "Diagnostics envelope (every line is a JSON-pointer path you may cite in evidence_refs)",
    args.diagnosticsBlock,
  );
  return `${page.block}
${envelope.block}

Return ONLY the JSON object matching the schema in the system prompt.`;
}

// ─────────────────────────────────────────────────────────────
// Primitive
// ─────────────────────────────────────────────────────────────

function diagnoseCacheKeyInputs(opts: DiagnoseOptions): unknown {
  const persona = opts.persona ?? {};
  return {
    url: opts.url,
    waitFor: opts.waitFor ?? DEFAULT_WAIT_CACHE_KEY,
    viewport: opts.viewport ?? persona.viewport,
    locale: persona.locale,
    timezone: persona.timezone,
    user_agent: persona.user_agent,
    // The page loads at this speed, so a result at another speed is not this one.
    network_profile: persona.network_profile,
    persona_id: persona.id,
    model: opts.model ?? DEFAULT_DIAGNOSE_MODEL,
    visual_rubrics: opts.visualRubrics,
    visual_custom_criteria: opts.visualCustomCriteria,
    visual_model: opts.visualModel,
    loads: loadCount(opts),
  };
}

function loadCount(opts: DiagnoseOptions): number {
  const asked = Math.round(opts.loads ?? DEFAULT_LOADS);
  return Number.isFinite(asked) ? Math.min(MAX_LOADS, Math.max(1, asked)) : DEFAULT_LOADS;
}

export async function diagnose(opts: DiagnoseOptions): Promise<DiagnoseResult> {
  return withResultCache<DiagnoseResult>({
    primitive: "diagnose",
    cacheKeyInputs: diagnoseCacheKeyInputs(opts),
    cacheEnabled: cacheEnabledFor(opts.cache, opts.url),
    cacheBust: opts.cacheBust,
    ttlMs: opts.cacheTtlMs,
    compute: () => computeDiagnose(opts),
  });
}

/** The page a diagnosis is about. */
interface DiagnoseSubject {
  url_input: string;
  url_final: string;
  title: string;
  loaded_at: string;
  screenshot: DiagnoseResult["screenshot"];
  may_still_be_loading: boolean;
  page_problem?: PageProblem;
  persona_id: string;
  artifacts_dir: string;
  diagnostics: DiagnoseResult["diagnostics"];
}

/** What came of diagnosing a {@link DiagnoseSubject}. */
interface DiagnoseOutcome {
  /** Set when the diagnosis failed. */
  error?: string;
  findings: DiagnoseFinding[];
  dropped: DroppedFinding[];
  executiveSummary: string;
  model: string;
  costUsd: number;
  durationMs: number;
}

/** The subject of a call, before its page was captured, with a folder for its files. */
function diagnoseSubject(opts: DiagnoseOptions): DiagnoseSubject {
  const artifactsRoot = opts.artifactsRoot ?? defaultDiagnoseArtifactsRoot();
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
  return {
    url_input: opts.url,
    url_final: opts.url,
    title: "",
    loaded_at: new Date().toISOString(),
    screenshot: null,
    may_still_be_loading: false,
    persona_id: opts.persona?.id ?? DEFAULT_DIAGNOSE_PERSONA_ID,
    artifacts_dir: makeRunDir(artifactsRoot),
    diagnostics: undefined,
  };
}

/** Open the page and read it into `subject`, with the options of `visual` added. Throws when that fails. */
async function captureForDiagnosis(
  subject: DiagnoseSubject,
  opts: DiagnoseOptions,
  visual: Partial<SeeOptions>,
): Promise<{ screenshot: Buffer; costUsd: number }> {
  let timings: LoadTimings | undefined;
  reportProgress({ done: 0, total: loadCount(opts) + 1, doing: "loading the page and scoring how it looks" });
  const captured: SeeResult = await (opts._see ?? see)({
    url: opts.url,
    persona: opts.persona,
    waitFor: opts.waitFor,
    viewport: opts.viewport,
    fullPage: true,
    includeDom: true,
    includeConsole: true,
    timeoutMs: opts.timeoutMs,
    headless: opts.headless,
    artifactsRoot: subject.artifacts_dir,
    ...visual,
    _read: async (page) => {
      timings = await readLoadTimings(page);
    },
  });
  // Copied before the status check so a failed capture still reports
  // the screenshot it took and what it spent.
  subject.url_final = captured.url_final;
  subject.title = captured.title;
  subject.screenshot = captured.screenshot;
  subject.may_still_be_loading = captured.may_still_be_loading === true;
  subject.page_problem = captured.page_problem;
  subject.diagnostics = captured.diagnostics;
  if (captured.status !== "ok") {
    throw new CaptureError(captured.error ?? "see failed during diagnose capture", captured.cost_usd);
  }
  if (!captured.screenshot) {
    throw new CaptureError("diagnose: see returned no screenshot", captured.cost_usd);
  }
  const performance = captured.diagnostics?.performance;
  reportLoads(subject, opts, performance ? [performance] : []);
  // A page that keeps visitors out is not loaded again to be timed.
  if (timings && performance && !captured.page_problem) {
    subject.diagnostics = { ...captured.diagnostics!, performance: await timedPerformance(subject, opts, { timings, performance }) };
  }
  return { screenshot: fs.readFileSync(captured.screenshot.path), costUsd: captured.cost_usd };
}

/** Tell the job this diagnosis belongs to which loads are done. The last part is judging what they showed. */
function reportLoads(subject: DiagnoseSubject, opts: DiagnoseOptions, loads: readonly PerformanceSignal[]): void {
  reportProgress({
    done: Math.max(1, loads.length),
    total: loadCount(opts) + 1,
    doing: "loading the page again, to time it",
    partial: {
      screenshot: subject.screenshot?.path,
      loads: loads.map(({ lcp_ms, fcp_ms, ttfb_ms, load_ms }) => ({ lcp_ms, fcp_ms, ttfb_ms, load_ms })),
    },
  });
}

interface TimedLoad {
  timings: LoadTimings;
  performance: PerformanceSignal;
}

/**
 * The page's performance with the timings of the load in the middle of a few,
 * and where the time of that load went: one load says little, as the next can
 * take twice as long. What is not a time (layout shift, sizes, counts) stays
 * that of `first`, the load that was looked at from top to bottom.
 */
async function timedPerformance(subject: DiagnoseSubject, opts: DiagnoseOptions, first: TimedLoad): Promise<PerformanceSignal> {
  const loads = [first, ...(await loadAgain(subject, opts, first, loadCount(opts) - 1))];
  const timings = loads.map((load) => load.timings);
  const { lcp_ms, fcp_ms, ttfb_ms, dom_content_loaded_ms, load_ms } = loads[middleLoad(timings)]!.performance;
  return { ...first.performance, lcp_ms, fcp_ms, ttfb_ms, dom_content_loaded_ms, load_ms, lcp_breakdown: lcpBreakdown(timings) };
}

/** Up to `times` more loads of the page, in a new browser each, while they fit in the time for them. One that fails is left out and ends them. */
async function loadAgain(subject: DiagnoseSubject, opts: DiagnoseOptions, first: TimedLoad, times: number): Promise<TimedLoad[]> {
  const loads: TimedLoad[] = [];
  const dir = path.join(subject.artifacts_dir, "loads");
  const started = Date.now();
  let longest = 0;
  try {
    while (loads.length < times) {
      throwIfCallCancelled();
      const begun = Date.now();
      const left = started + MORE_LOADS_LIMIT_MS - begun;
      if (left <= longest) break;
      let timings: LoadTimings | undefined;
      const { status, diagnostics } = await (opts._see ?? see)({
        url: opts.url,
        persona: opts.persona,
        waitFor: opts.waitFor,
        viewport: opts.viewport,
        fullPage: false,
        includeDom: false,
        includeConsole: false,
        timeoutMs: Math.min(opts.timeoutMs ?? 30_000, left),
        headless: opts.headless,
        artifactsRoot: dir,
        _read: async (page) => {
          timings = await readLoadTimings(page, first.timings);
        },
      });
      if (status !== "ok" || !timings || !diagnostics?.performance) break;
      loads.push({ timings, performance: diagnostics.performance });
      reportLoads(subject, opts, [first, ...loads].map((load) => load.performance));
      longest = Math.max(longest, Date.now() - begun);
    }
  } finally {
    // Its screenshots are of the page the first load shows.
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return loads;
}

/** A capture that failed, and what it had cost by then. */
class CaptureError extends Error {
  constructor(message: string, readonly costUsd: number) {
    super(message);
    this.name = "CaptureError";
  }
}

/** The result of diagnosing `subject`, also written to `diagnose.json` in its folder. */
function diagnoseResult(subject: DiagnoseSubject, outcome: DiagnoseOutcome): DiagnoseResult {
  const { error, dropped } = outcome;
  const { diagnostics } = subject;
  // Sort findings: severity desc, confidence desc.
  const findings = [...outcome.findings].sort((a, b) => {
    const dSev = severityRank(b.severity) - severityRank(a.severity);
    if (dSev !== 0) return dSev;
    return b.confidence - a.confidence;
  });

  // A failed diagnosis evaluated nothing. Scoring it would rate every
  // dimension with data "No findings — passes" and the page 100, which a
  // caller reading only the score takes for a clean bill of health.
  const failed = error !== undefined;
  const dimensionScores = failed ? [] : buildDimensionScores(findings, diagnostics);
  const overallHealth = failed ? null : computeOverallHealthScore(dimensionScores, findings);

  const result: DiagnoseResult = {
    schema_version: RESULT_SCHEMA_VERSION,
    url_input: subject.url_input,
    url_final: subject.url_final,
    title: subject.title,
    loaded_at: subject.loaded_at,
    status: failed ? "error" : "ok",
    error,
    executive_summary: outcome.executiveSummary,
    overall_health_score: overallHealth,
    dimension_scores: dimensionScores,
    findings,
    findings_by_dimension: indexFindingsByDimension(findings),
    ...(dropped.length > 0 ? { dropped_findings: dropped } : {}),
    screenshot: subject.screenshot,
    ...(subject.may_still_be_loading ? { may_still_be_loading: true } : {}),
    ...(subject.page_problem ? { page_problem: subject.page_problem } : {}),
    persona_id: subject.persona_id,
    artifacts_dir: subject.artifacts_dir,
    model: outcome.model,
    cost_usd: outcome.costUsd,
    duration_ms: outcome.durationMs,
    ...(diagnostics ? { diagnostics } : {}),
  };

  // Sidecar for reproducibility.
  try {
    fs.writeFileSync(
      path.join(subject.artifacts_dir, "diagnose.json"),
      JSON.stringify(result, null, 2) + "\n",
      "utf8",
    );
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "diagnose: failed to write diagnose.json sidecar",
    );
  }

  return result;
}

async function computeDiagnose(opts: DiagnoseOptions): Promise<DiagnoseResult> {
  const t0 = Date.now();
  const model = opts.model ?? DEFAULT_DIAGNOSE_MODEL;
  const subject = diagnoseSubject(opts);
  let costUsd = 0;
  let judged: Pick<DiagnoseOutcome, "error" | "findings" | "dropped" | "executiveSummary">;

  try {
    const captured = await captureForDiagnosis(subject, opts, {
      visualScoring: "eager",
      visualRubrics: opts.visualRubrics,
      visualCustomCriteria: opts.visualCustomCriteria,
      visualModel: opts.visualModel ?? model,
      _callVision: opts._callVision,
    });
    costUsd += captured.costUsd;

    const compressed = await compressForVisionMulti(captured.screenshot);
    const multiImage = compressed.length > 1;
    const systemPrompt = buildDiagnoseSystemPrompt();
    const baseUserPrompt = buildDiagnoseUserPrompt({
      urlFinal: subject.url_final,
      title: subject.title,
      diagnosticsBlock: serializeDiagnosticsForPrompt(subject.diagnostics),
    });
    const userPrompt = multiImage
      ? baseUserPrompt + MULTI_IMAGE_PROMPT_NOTE
      : baseUserPrompt;

    const callVisionImpl = opts._callVision ?? callVision;
    reportProgress({ done: loadCount(opts), doing: "judging what the page showed" });
    const resp = await callVisionImpl({
      model,
      systemPrompt,
      userPrompt,
      images: compressed.map((c) => ({
        base64: c.base64,
        mediaType: c.mediaType,
      })),
      maxTokens: 6144,
    });
    costUsd += resp.costUsd;

    if (resp.noAnswer) throw new Error(`The vision model gave no diagnosis. ${resp.noAnswer}`);

    // A reply that cannot be read, or that has no list of findings, says
    // nothing about the page: the diagnosis failed. Scoring it would rate
    // every dimension "passes" and the page 100.
    let parsed: unknown;
    try {
      parsed = extractJson(resp.text);
    } catch (jsonErr) {
      throw new Error(
        `The vision model's reply could not be read as JSON (${
          jsonErr instanceof Error ? jsonErr.message : String(jsonErr)
        }). Re-run with cache_bust=true; if it repeats, the model is not following the diagnose prompt.`,
        { cause: jsonErr },
      );
    }
    const listed =
      parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>).findings
        : undefined;
    if (!Array.isArray(listed)) {
      throw new Error(
        "The vision model's reply has no list of findings. Re-run with cache_bust=true; if it repeats, the model is not following the diagnose prompt.",
      );
    }
    const { findings, dropped, executiveSummary } = parseDiagnoseRawJson(parsed, subject.diagnostics);
    if (listed.length > 0 && findings.length === 0) {
      throw new Error(
        `None of the ${listed.length} findings in the vision model's reply could be used. Re-run with cache_bust=true.\nA finding is dropped when it lacks a valid severity, dimension, title or description, when a finding above low severity cites no evidence the page's diagnostics contain, or when it names a dimension that was not checked.`,
      );
    }
    judged = {
      findings,
      dropped,
      executiveSummary:
        executiveSummary ||
        (findings.length > 0 ? "Diagnose produced findings but no executive summary." : "No findings."),
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (err instanceof CaptureError) costUsd += err.costUsd;
    log.warn({ err: error, url: opts.url, runDir: subject.artifacts_dir }, "diagnose: failed");
    judged = { error, findings: [], dropped: [], executiveSummary: `Diagnose failed: ${error}` };
  }

  return diagnoseResult(subject, { ...judged, model, costUsd, durationMs: Date.now() - t0 });
}

// ─────────────────────────────────────────────────────────────
// Judged by the AI that called the tool
// ─────────────────────────────────────────────────────────────

/** What a diagnose call without a model keeps until its answer comes. */
export interface DiagnoseMaterial extends BaseMaterial {
  subject: DiagnoseSubject;
  criteria: JudgeCriterionSpec[];
  rubrics: JudgeRubricKind[];
  answer_format: Schema;
  durationMs: number;
}

const TEXT: Schema = { type: "string", minLength: 1 };

/** What an answer to a diagnose request looks like. */
function diagnoseAnswerFormat(criteria: JudgeCriterionSpec[]): Schema {
  return {
    type: "object",
    required: ["executive_summary", "visual_verdicts", "findings"],
    properties: {
      executive_summary: TEXT,
      visual_verdicts: { type: "array", items: criterionEntryFormat(criteria, ["score"]) },
      findings: {
        type: "array",
        items: {
          type: "object",
          required: ["severity", "dimension", "title", "description", "recommendation"],
          properties: {
            id: { type: "string" },
            severity: { type: "string", enum: VALID_SEVERITIES },
            dimension: { type: "string", enum: VALID_DIMENSIONS },
            title: TEXT,
            description: TEXT,
            root_cause: { type: "string" },
            recommendation: TEXT,
            confidence: { type: "number", minimum: 0, maximum: 1 },
            evidence_refs: {
              type: "array",
              items: { type: "object", required: ["path"], properties: { path: TEXT, value: {}, note: { type: "string" } } },
            },
            standards_mapping: {
              type: "array",
              items: { type: "object", required: ["framework", "id"], properties: { framework: TEXT, id: TEXT, url: TEXT } },
            },
            affected_location: { type: "string" },
            affected_url: { type: "string" },
            affected_selector: { type: "string" },
          },
        },
      },
    },
  };
}

/**
 * Capture the page and return what the calling AI needs to diagnose it.
 * Calls no model. When the page cannot be captured, returns the same error
 * result as {@link diagnose}.
 */
export async function requestDiagnose(opts: DiagnoseOptions): Promise<JudgementRequest | DiagnoseResult> {
  const t0 = Date.now();
  const { criteria, rubrics } = resolveCriteria({ rubrics: opts.visualRubrics, customCriteria: opts.visualCustomCriteria });
  const subject = diagnoseSubject(opts);
  const { artifacts_dir } = subject;
  try {
    const { screenshot } = await captureForDiagnosis(subject, opts, {});
    const images = await writeImageParts(screenshot, artifacts_dir);
    const answerFormat = diagnoseAnswerFormat(criteria);
    const material: DiagnoseMaterial = {
      subject,
      criteria,
      rubrics,
      images,
      answer_format: answerFormat,
      durationMs: Date.now() - t0,
    };
    return requestJudgement("diagnose", material, criteria, {
      how_to_answer: [
        lookAtImages("diagnose", images),
        "Read measurements. In visual_verdicts, score how the page looks on every criterion from 0 to 10 (10 is best) with a one-sentence rationale.",
        ...(criteria.some(mayAnswerCannotTell) ? [CANNOT_TELL_RULE] : []),
        READING_RULES,
        "In findings, list what is wrong, why, and how to fix it, at most 12. One above low severity must cite in evidence_refs a path from measurements, or /diagnostics/visual/verdicts/<criterion id> for what you scored; without one it is dropped. critical: blocks users or breaches security or privacy; high: severely degraded; medium: noticeable; low: polish. confidence is 0 to 1.",
        "In executive_summary, tell the main story in at most 3 sentences.",
        sendAnswer("diagnose", "to get the health score worked out and saved"),
      ].join(" "),
      answer_format: answerFormat,
      url_final: subject.url_final,
      title: subject.title,
      measurements: serializeDiagnosticsForPrompt(subject.diagnostics),
      ...(subject.may_still_be_loading ? { may_still_be_loading: true } : {}),
      ...(subject.page_problem ? { page_problem: subject.page_problem } : {}),
      artifacts_dir,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    log.warn({ err: error, url: opts.url, runDir: artifacts_dir }, "diagnose: could not capture the page to be diagnosed");
    return diagnoseResult(subject, {
      error,
      findings: [],
      dropped: [],
      executiveSummary: `Diagnose failed: ${error}`,
      model: CALLER_MODEL,
      costUsd: 0,
      durationMs: Date.now() - t0,
    });
  }
}

/**
 * The result of the diagnosis `material` with the calling AI's `answer`.
 * Throws `AnswerError`, and writes nothing, when the answer cannot be used:
 * also when every finding in it would be dropped, which would leave a page
 * with problems a perfect score.
 */
export function answerDiagnose(material: DiagnoseMaterial, answer: unknown): DiagnoseResult {
  const { subject, criteria, rubrics, durationMs } = material;
  const given = checkedAnswer("diagnose", answer, material.answer_format, (a) =>
    criterionProblems(a, "visual_verdicts", criteria, ["score"]),
  );
  const visual = buildVisualScoring({
    raw: { verdicts: verdictsIn(given.visual_verdicts, criteria), findings: [], summary: null, costUsd: 0 },
    criteria,
    notScored: notScoredIn(given.visual_verdicts),
    rubrics,
    model: CALLER_MODEL,
    durationMs,
  });
  const diagnostics: DiagnoseSubject["diagnostics"] = { collected_at: "always", ...subject.diagnostics, visual };
  const { findings, dropped, executiveSummary } = parseDiagnoseRawJson(given, diagnostics);
  if (findings.length === 0 && dropped.length > 0) {
    throw new AnswerError("diagnose", dropped.map((d) => `${JSON.stringify(d.title)} cannot be used: ${d.reason}`));
  }
  return diagnoseResult({ ...subject, diagnostics }, {
    findings,
    dropped,
    executiveSummary,
    model: CALLER_MODEL,
    costUsd: 0,
    durationMs,
  });
}

// ─────────────────────────────────────────────────────────────
// Defensive parse — drop hallucinated entries
// ─────────────────────────────────────────────────────────────

/** A finding that was left out, and why. */
export interface DroppedFinding {
  title: string;
  reason: string;
}

export interface ParsedDiagnose {
  findings: DiagnoseFinding[];
  dropped: DroppedFinding[];
  executiveSummary: string;
}

export function parseDiagnoseRawJson(
  raw: unknown,
  diagnostics: SeeResult["diagnostics"] | undefined,
): ParsedDiagnose {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const executiveSummary =
    typeof obj.executive_summary === "string" ? obj.executive_summary : "";
  const findingsIn = Array.isArray(obj.findings) ? (obj.findings as unknown[]) : [];

  const findings: DiagnoseFinding[] = [];
  const dropped: DroppedFinding[] = [];
  for (const f of findingsIn) {
    const parsed = parseFinding(f, diagnostics);
    if ("reason" in parsed) dropped.push(parsed);
    else findings.push(parsed);
  }

  return { findings, dropped, executiveSummary };
}

function parseFinding(
  raw: unknown,
  diagnostics: SeeResult["diagnostics"] | undefined,
): DiagnoseFinding | DroppedFinding {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  const severity = asEnum(o.severity, VALID_SEVERITIES);
  const dimension = asEnum(o.dimension, VALID_DIMENSIONS);
  const title = asNonEmpty(o.title);
  const description = asNonEmpty(o.description);
  if (!severity || !dimension || !title || !description) {
    return { title: title ?? "(untitled)", reason: "it needs a valid severity and dimension, a title and a description." };
  }

  const id =
    asNonEmpty(o.id) ??
    fallbackFindingId(dimension, title);
  const rootCause = asNonEmpty(o.root_cause) ?? "";
  const recommendation = asNonEmpty(o.recommendation) ?? "";

  // `Number` reads null, "" and [] as 0, which would be "surely not a defect".
  const confidenceRaw =
    typeof o.confidence === "string" && o.confidence.trim() !== "" ? Number(o.confidence) : o.confidence;
  const confidence = typeof confidenceRaw === "number" && Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : 0.5;

  const allRefs = parseEvidenceRefs(o.evidence_refs);
  const standardsMapping = parseStandardsMapping(o.standards_mapping);

  // Anti-hallucination, part 2: an evidence_ref must point at a path that
  // actually exists in the diagnostics envelope the model was shown. Before
  // this, any non-empty string passed — so a model could cite
  // `/diagnostics/accessibility/contrast` (no such collector) and the finding
  // sailed through. Keep only refs whose path is grounded in the real
  // serialized diagnostics.
  const validPaths = collectDiagnosticsPaths(diagnostics);
  const evidenceRefs = allRefs.filter((r) => isGroundedPath(r.path, validPaths));

  // severity != 'low' MUST cite at least one GROUNDED evidence ref. Drop the
  // finding rather than emit a claim sourced from fabricated paths.
  if (severity !== "low" && evidenceRefs.length === 0) {
    log.warn(
      { id, severity, dimension, title, citedPaths: allRefs.map((r) => r.path) },
      "diagnose: dropped finding without grounded evidence_refs (anti-hallucination)",
    );
    return { title, reason: `it is ${severity} but its evidence_refs name no path that was measured or scored.` };
  }

  // Soft anti-hallucination: drop findings that name dimensions whose
  // collectors did not run. (E.g. performance finding when /diagnostics/performance
  // was absent.)
  if (!dimensionDataAvailable(dimension, diagnostics)) {
    log.warn(
      { id, dimension },
      "diagnose: dropped finding for dimension with no collected data",
    );
    return { title, reason: `nothing was measured for the dimension ${dimension}.` };
  }

  return {
    id,
    severity,
    dimension,
    title,
    description,
    root_cause: rootCause,
    recommendation,
    confidence,
    evidence_refs: evidenceRefs,
    standards_mapping: standardsMapping,
    affected_location: asNonEmpty(o.affected_location),
    affected_url: asNonEmpty(o.affected_url),
    affected_selector: asNonEmpty(o.affected_selector),
  };
}

function parseEvidenceRefs(v: unknown): EvidenceRef[] {
  if (!Array.isArray(v)) return [];
  const out: EvidenceRef[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const path = asNonEmpty(o.path);
    if (!path) continue;
    const value =
      typeof o.value === "string"
        ? o.value
        : o.value === null || o.value === undefined
          ? ""
          : String(o.value);
    out.push({
      path,
      value,
      note: asNonEmpty(o.note),
    });
  }
  return out;
}

function parseStandardsMapping(v: unknown): StandardsReference[] {
  if (!Array.isArray(v)) return [];
  const out: StandardsReference[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const framework = asNonEmpty(o.framework);
    const id = asNonEmpty(o.id);
    if (!framework || !id) continue;
    out.push({
      framework,
      id,
      url: asNonEmpty(o.url),
      label: asNonEmpty(o.label),
    });
  }
  return out;
}

/**
 * The set of JSON-pointer paths the model was actually shown — derived from
 * the SAME serializer that builds the prompt's diagnostics block, so "what
 * the model can cite" and "what we validate against" can never drift apart.
 * Every rendered line carries its `/diagnostics/...` path as the leading
 * token; collect them all.
 */
function collectDiagnosticsPaths(
  diagnostics: SeeResult["diagnostics"] | undefined,
): Set<string> {
  const paths = new Set<string>();
  const block = serializeDiagnosticsForPrompt(diagnostics);
  for (const line of block.split("\n")) {
    for (const token of line.trim().split(/\s+/)) {
      if (token.startsWith("/diagnostics/")) {
        paths.add(token.replace(/\/+$/, ""));
      }
    }
  }
  return paths;
}

/**
 * A cited evidence path is grounded if it lines up (segment-wise) with a path
 * the model was actually shown: an exact match, an ancestor of a rendered
 * path (e.g. `/diagnostics/performance`), or a descendant of one (citing a
 * field deeper than the summary rendered). A fabricated section like
 * `/diagnostics/accessibility/*` matches none and is rejected, and so is
 * `/diagnostics` itself, which names no measurement.
 */
function isGroundedPath(refPath: string, validPaths: Set<string>): boolean {
  const p = refPath.replace(/\/+$/, "");
  if (!p.startsWith("/diagnostics/")) return false;
  if (validPaths.has(p)) return true;
  for (const vp of validPaths) {
    if (vp.startsWith(p + "/") || p.startsWith(vp + "/")) return true;
  }
  return false;
}

function dimensionDataAvailable(
  dim: DiagnoseDimension,
  diagnostics: SeeResult["diagnostics"] | undefined,
): boolean {
  if (!diagnostics) {
    // No diagnostics envelope at all → only cross_cutting findings are
    // legal (they don't claim to be sourced from any specific dimension).
    return dim === "cross_cutting" || dim === "security" || dim === "seo";
  }
  switch (dim) {
    case "performance":
      return Boolean(diagnostics.performance);
    case "visual":
      return Boolean(diagnostics.visual);
    case "whitebox":
      return (
        Boolean(diagnostics.network) ||
        Boolean(diagnostics.popups) ||
        Boolean(diagnostics.cookies) ||
        Boolean(diagnostics.storage)
      );
    case "privacy":
      return Boolean(diagnostics.cookies) || Boolean(diagnostics.storage);
    case "accessibility":
    case "security":
    case "seo":
    case "cross_cutting":
      // These dimensions don't have dedicated collectors yet — allow them
      // through if the model can substantiate via evidence_refs (which
      // are checked separately).
      return true;
  }
}

function asEnum<T extends string>(v: unknown, allowed: T[]): T | undefined {
  return typeof v === "string" && allowed.includes(v as T) ? (v as T) : undefined;
}

function asNonEmpty(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v : undefined;
}

function fallbackFindingId(dim: DiagnoseDimension, title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 50);
  return `${dim}_${slug || "issue"}`;
}

// ─────────────────────────────────────────────────────────────
// Health-score math
// ─────────────────────────────────────────────────────────────

function severityRank(s: DiagnoseSeverity): number {
  return { critical: 4, high: 3, medium: 2, low: 1 }[s];
}

/**
 * Per-dimension weight in the overall health score. Values sum to 1.0
 * across the dimensions actually present. Performance + visual are
 * weighted slightly higher because they are the dimensions with hard
 * collected data; security / seo / accessibility lean on inference.
 */
const DIMENSION_WEIGHTS: Record<DiagnoseDimension, number> = {
  performance: 1.0,
  visual: 1.0,
  whitebox: 0.8,
  accessibility: 0.8,
  security: 0.8,
  privacy: 0.7,
  seo: 0.6,
  cross_cutting: 0.5,
};

const SEVERITY_PENALTY: Record<DiagnoseSeverity, number> = {
  critical: 35,
  high: 20,
  medium: 8,
  low: 2,
};

export function buildDimensionScores(
  findings: DiagnoseFinding[],
  diagnostics: SeeResult["diagnostics"] | undefined,
): DiagnoseDimensionScore[] {
  const byDim = new Map<DiagnoseDimension, DiagnoseFinding[]>();
  for (const f of findings) {
    const arr = byDim.get(f.dimension) ?? [];
    arr.push(f);
    byDim.set(f.dimension, arr);
  }

  // Always include dimensions with collected data even if there are no
  // findings — "we looked, you're clean" is itself useful signal.
  const present = new Set<DiagnoseDimension>(byDim.keys());
  if (diagnostics?.performance) present.add("performance");
  if (diagnostics?.visual) present.add("visual");
  if (
    diagnostics?.network ||
    diagnostics?.popups ||
    diagnostics?.cookies ||
    diagnostics?.storage
  ) {
    present.add("whitebox");
  }
  if (diagnostics?.cookies || diagnostics?.storage) present.add("privacy");

  const out: DiagnoseDimensionScore[] = [];
  for (const dim of present) {
    const arr = byDim.get(dim) ?? [];
    const counts = {
      critical: arr.filter((f) => f.severity === "critical").length,
      high: arr.filter((f) => f.severity === "high").length,
      medium: arr.filter((f) => f.severity === "medium").length,
      low: arr.filter((f) => f.severity === "low").length,
    };
    let score = 100;
    for (const f of arr) {
      score -= SEVERITY_PENALTY[f.severity] * f.confidence;
    }
    score = Math.max(0, Math.min(100, Math.round(score)));
    const summary = arr.length === 0
      ? "No findings — dimension passes audit."
      : `${arr.length} finding${arr.length === 1 ? "" : "s"} (${counts.critical}C/${counts.high}H/${counts.medium}M/${counts.low}L).`;
    out.push({ dimension: dim, score, finding_counts: counts, summary });
  }
  return out;
}

export function computeOverallHealthScore(
  dimensionScores: DiagnoseDimensionScore[],
  findings: DiagnoseFinding[],
): number {
  if (dimensionScores.length === 0) {
    // No dimensions evaluated — fall back to a simple findings-based score
    // so the field is never spurious-100 on a failed run.
    if (findings.length === 0) return 100;
    let s = 100;
    for (const f of findings) s -= SEVERITY_PENALTY[f.severity] * f.confidence;
    return Math.max(0, Math.min(100, Math.round(s)));
  }
  let weighted = 0;
  let totalWeight = 0;
  for (const ds of dimensionScores) {
    const w = DIMENSION_WEIGHTS[ds.dimension] ?? 0.5;
    weighted += ds.score * w;
    totalWeight += w;
  }
  return totalWeight > 0 ? Math.round(weighted / totalWeight) : 100;
}

export function indexFindingsByDimension(
  findings: DiagnoseFinding[],
): Record<DiagnoseDimension, string[]> {
  const out: Partial<Record<DiagnoseDimension, string[]>> = {};
  for (const f of findings) {
    const arr = out[f.dimension] ?? [];
    arr.push(f.id);
    out[f.dimension] = arr;
  }
  return out as Record<DiagnoseDimension, string[]>;
}
