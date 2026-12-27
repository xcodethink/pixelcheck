/**
 * Result schema — stable contract for every result the auditor emits to AI
 * agents and external consumers.
 *
 * What lives here:
 *   - RESULT_SCHEMA_VERSION (SemVer string, single source of truth)
 *   - Zod schemas for every public-facing result shape (audit, critic, gate,
 *     benchmark, mutation, MCP tool envelopes)
 *   - validateResult() helper — safeParse + warn-not-throw, never blocks the
 *     producer in v1.0.0 (observe-then-enforce)
 *   - attachSchemaVersion() helper — idempotent; sets schema_version on a
 *     plain object only when absent
 *
 * What this file deliberately does NOT do:
 *   - It does not re-export existing Result interfaces (those live in their
 *     home modules — types.ts, critic.ts, calibration/runner.ts, etc.)
 *   - It does not throw on validation failure. v1.0.0 is observe-only; once
 *     the calibration period proves zero drift, a future task may flip the
 *     mode to enforce.
 *
 * SemVer policy (see docs/contracts/RESULT_SCHEMA.md and ADR-007):
 *   - patch (1.0.x) — clarifications / type tightening with no shape change
 *   - minor (1.x.0) — additive: new optional field, never rename / remove
 *   - major (x.0.0) — breaking: rename / remove / type-narrow an existing field
 *
 * The schemas here intentionally mark `schema_version` as OPTIONAL so legacy
 * fixtures and partial unit-test objects continue to validate. Producers
 * (runAudit, runCritic, runCalibration, runBenchmark, mcp handlers) are
 * responsible for stamping the version onto every emitted result.
 */

import { z } from "zod";
import { OTHER_BROWSERS, type OtherBrowser } from "./browser/browser-name.js";
import { ProjectConfigSchema } from "./types.js";
import { getLogger } from "./logger.js";

// ─────────────────────────────────────────────────────────────
// Version
// ─────────────────────────────────────────────────────────────

/**
 * The schema version stamped onto every result emitted at or after this
 * release. Bump per the SemVer policy above when the shape changes.
 *
 * Distinct from `SCHEMA_VERSION` in `history.ts`, which is a SQLite
 * `user_version` integer for DB migrations.
 *
 * Version history:
 *   1.0.0 — initial release
 *   1.1.0 — added optional `cache` field to primitive result envelopes
 *           (see / act / extract / judge / compare). Additive minor
 *           per ADR-007 SemVer policy. Producers without a cache layer
 *           (audit, critic, etc.) are unaffected.
 *   1.2.0 — added the `list_capabilities` self-describe tool envelope
 *           (ListCapabilitiesResult + ToolCapability + EnvVarDoc +
 *           CostEstimate + CacheInfo). Additive minor — no existing
 *           envelope changed. (ADR-016)
 *   1.3.0 — added optional `diagnostics` envelope to See / Act / Extract
 *           / Compare result schemas. Carries multi-dimensional audit
 *           data (popups, network, cookies, storage, performance,
 *           visual). It began with placeholder sub-schemas; the
 *           four white-box ones then got their fields
 *           (PopupSnapshot / NetworkLog / Cookie / StorageSnapshot)
 *           without bumping the version — sub-schema field shape changes
 *           DURING a minor cycle still count as additive minor as long
 *           as no required-field has been removed (the v1.2.0 placeholder
 *           shapes were `passthrough()` so they never required any
 *           field). So did PerformanceMetrics +
 *           PerformanceResourceCounts (Core Web Vitals: LCP / CLS / INP /
 *           FCP / TTFB plus supporting page-load + resource-type metrics)
 *           which `PerformanceSignalCollector`
 *           (src/agent/signals/performance.ts) fills for see / act /
 *           extract. The `diagnose`
 *           primitive came with `DiagnoseResultSchema` (commercial-grade
 *           findings: confidence + standards_mapping + evidence_refs +
 *           overall_health_score + dimension_scores + executive_summary)
 *           — net additive, no version bump. VisualScoring got its fields
 *           (verdicts / findings / overall_score / summary, mirroring
 *           a normalized subset of JudgeResult) and a new
 *           VisualCollector, which reuses the existing rubric-based
 *           callVision path (AESTHETIC_CRITERIA / DARK_PATTERN_CRITERIA);
 *           gated by `cfg.visualScoring: 'off' | 'auto' | 'eager'` with
 *           default `'off'` because the call has real LLM cost (other
 *           diagnostics are passive observers). Additive minor per
 *           ADR-007 — pre-1.3.0 consumers see the field as unknown and
 *           ignore it. (ADR-034)
 *   1.4.0 — added optional `summary.planned` on AuditRun.
 *   2.0.0 — major. Two loosened fields: `DiagnoseResult.overall_health_score`
 *           may be `null` (no score could be computed, as opposed to a
 *           perfect 100), and five `ToolCapability` fields (`description`,
 *           `input_schema`, `cacheable`, `cost_estimate_usd`,
 *           `side_effects`) became optional; `name`, `kind` and `requires`
 *           stay required. Everything else is additive: execution-failure
 *           fields on AuditUrlResult / ExploreUrlResult, `layout` and
 *           `may_still_be_loading` on the page primitives,
 *           `diagnostics.cookie_count`, `locale` / `viewport` on
 *           PersonaSummary, and the `network` / `browser` env-var scopes.
 *           The fields land together, ahead of the code that fills them,
 *           so the contract moves once instead of once per change.
 *   2.1.0 — added optional `visual_state` and `key_elements` on SeeResult.
 *           `see` already returned them when given a goal; the contract
 *           did not declare them, so the published JSON Schema (which
 *           allows no other fields) rejected those replies. Additive minor.
 *   3.0.0 — major. The MCP replies of `see` and `act` no longer hold
 *           `diagnostics.network`, `cookies`, `storage` and `performance`
 *           by default: `summary`, `failures` and `file` stand for them.
 *           `diagnostics: "full"` and the library's results keep them. The
 *           schemas themselves only gained optional fields, among them
 *           `network_guard` on AuditRun and BenchmarkReport, `not_run` on
 *           AuditRun, and
 *           `judged_by` and `not_scored` on audits. `audit_url` and
 *           `explore_url` reply with the new AuditBrief when the calling AI
 *           does the audit, and a long call replies with the new JobResult
 *           when it is not done in time. `EnvVarDoc.required` and
 *           `default` are optional.
 *           MCP replies also leave out what the AI that called does not need
 *           or would read twice, among them `schema_version`, `artifacts_dir`
 *           and `url_input` when it is `url_final`; those fields are optional
 *           in the schemas now, and `PIXELCHECK_REPLY=v4` brings them back.
 *           `report_json` and `report_html` of AuditUrlResult are optional:
 *           a report that could not be written is named in `warnings`,
 *           which CalibrationReport, BenchmarkReport and
 *           CalibrateCriticResult gained for the same reason.
 */
export const RESULT_SCHEMA_VERSION = "3.0.0";

const SchemaVersionField = z
  .string()
  .regex(/^\d+\.\d+\.\d+$/, "schema_version must be SemVer (x.y.z)")
  .optional();

// ─────────────────────────────────────────────────────────────
// Cross-cutting metadata
// ─────────────────────────────────────────────────────────────

/**
 * Annotation attached by the result cache to primitive result
 * envelopes. Always present on cache-aware primitives regardless of
 * whether the call was a hit or miss, so consumers can distinguish
 * "cache disabled / not applicable" (field absent) from "cache miss"
 * (`hit: false`) from "cache hit" (`hit: true`).
 *
 * On hit the source primitive's `cost_usd` is zeroed and the original
 * cost moves to `cache.cost_saved_usd` so downstream aggregators (e.g.
 * `compare` summing two judge calls) do not double-count cached work.
 */
export const ResultCacheMetaSchema = z.object({
  hit: z.boolean(),
  age_ms: z.number().nonnegative(),
  key: z.string().regex(/^[0-9a-f]{64}$/, "key must be a 64-char sha256 hex"),
  cost_saved_usd: z.number().nonnegative().optional(),
});

// ─────────────────────────────────────────────────────────────
// Diagnostics envelope (ADR-034: the multi-dimensional audit)
// ─────────────────────────────────────────────────────────────
//
// Optional sub-object on every primitive result (See / Act / Extract /
// Compare). Carries audit data that does not fit the existing root-
// level fields (`url_input`, `console`, `dom`, `screenshot`, ...).
//
// 1.3.0 began with placeholder sub-schemas, permissive on purpose
// (`passthrough()` + minimal required keys), so that each could get its
// fields in a later minor release without a major schema bump.
//
// Default `collected_at` is `'always'` — per ADR-034 a professional
// audit never short-circuits. The `'on_failure'` value is reserved for
// a future opt-in performance optimization where a caller explicitly
// trades audit completeness for token savings.

/** Popup window snapshot — secondary pages opened by the main page via
 *  window.open() / OAuth / SSO / share dialogs. Index is stable across
 *  the session even after a popup closes; closed popups retain
 *  `last_seen_url` / `last_seen_title` so audit consumers can still
 *  reason about which popup completed. */
export const PopupSnapshotSchema = z.object({
  /** Stable index assigned in registration order. Never re-shifted. */
  index: z.number().int().nonnegative(),
  /** Current URL. Empty when closed. */
  url: z.string(),
  /** Current title. Empty when closed or when cross-origin restricts read. */
  title: z.string(),
  /** First N chars of `document.body.innerText`. Empty for cross-origin
   *  popups that block DOM access (e.g. accounts.google.com). Capped at
   *  POPUP_BODY_TEXT_MAX_BYTES (2 KB) to bound result size. */
  body_text: z.string(),
  /** True when this popup has been closed (by user or window.close()). */
  closed: z.boolean(),
  /** URL captured the last time this popup was queried while alive. Lets
   *  the audit reason "popup at accounts.google.com closed → OAuth flow
   *  likely succeeded" rather than seeing an opaque `closed: true`. */
  last_seen_url: z.string().optional(),
  /** Title companion to last_seen_url. */
  last_seen_title: z.string().optional(),
});

/** Per-entry shape inside `NetworkLogSchema.requests`. */
export const NetworkRequestEntrySchema = z.object({
  url: z.string(),
  method: z.string(),
  resource_type: z.string().optional(),
  status: z.number().int().nullable(),
  duration_ms: z.number().nonnegative().nullable(),
  size_bytes: z.number().int().nonnegative().nullable(),
  /** From-cache flag for response, when known. */
  from_cache: z.boolean().optional(),
  /** Added in 3.0.0. A rule of the call (`mocks`) answered it, and the
   *  server never got it. */
  mocked: z.literal(true).optional(),
});

/** Per-entry shape inside `NetworkLogSchema.failures`. */
export const NetworkFailureEntrySchema = z.object({
  url: z.string(),
  method: z.string(),
  resource_type: z.string().optional(),
  /** Playwright failure error text (e.g. "net::ERR_FAILED"). */
  error_text: z.string(),
  /** Added in 3.0.0. A rule of the call (`mocks`) failed it. */
  mocked: z.literal(true).optional(),
});

/** Network log — request + failure counts plus per-entry metadata. We
 *  capture URL / method / status / duration / failure reason but NOT
 *  request bodies or response bodies — bodies leak PII and balloon
 *  result size. Capped at NETWORK_REQUEST_CAP per primitive call. */
export const NetworkLogSchema = z.object({
  request_count: z.number().int().nonnegative(),
  failure_count: z.number().int().nonnegative(),
  /** Truncated to NETWORK_REQUEST_CAP entries when more requests
   *  occurred. `truncated_count` reports how many extra were dropped. */
  requests: z.array(NetworkRequestEntrySchema),
  failures: z.array(NetworkFailureEntrySchema),
  /** When > 0, indicates `requests` was truncated due to cap. */
  truncated_count: z.number().int().nonnegative().optional(),
});

/** Cookie snapshot from `BrowserContext.cookies()`. Field names mirror
 *  Playwright's Cookie type (snake_case in our envelope). `value` is
 *  redacted per ADR-006 secrets-redaction when the cookie name matches
 *  any of the project's redact_patterns (defaults include
 *  password/token/secret/auth/session/api_key). */
export const CookieSchema = z.object({
  name: z.string(),
  value: z.string(),
  domain: z.string(),
  path: z.string(),
  /** Unix epoch seconds. -1 for session cookies. */
  expires: z.number(),
  http_only: z.boolean(),
  secure: z.boolean(),
  same_site: z.enum(["Strict", "Lax", "None"]).optional(),
});

/** Storage snapshot — localStorage + sessionStorage key-value maps.
 *  Values matching redact_patterns are replaced with `[REDACTED]`
 *  inline. Per-value cap of STORAGE_VALUE_MAX_BYTES (2 KB) — longer
 *  values get truncated with a `[…truncated N bytes]` suffix. */
export const StorageSnapshotSchema = z.object({
  local_storage: z.record(z.string(), z.string()),
  session_storage: z.record(z.string(), z.string()),
  /** Counts BEFORE truncation/redaction. */
  local_storage_keys: z.number().int().nonnegative(),
  session_storage_keys: z.number().int().nonnegative(),
});

/** Per-resource-type counts inside `PerformanceMetricsSchema.resources`. */
export const PerformanceResourceCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  script: z.number().int().nonnegative(),
  stylesheet: z.number().int().nonnegative(),
  image: z.number().int().nonnegative(),
  xhr_or_fetch: z.number().int().nonnegative(),
});

/**
 * Where the time to the largest contentful paint went, for the load in the
 * middle of those `diagnose` made. The four parts add up to `lcp_ms`; they
 * are absent when the browser did not time the server's answer or the
 * element's file.
 */
export const LcpBreakdownSchema = z.object({
  /** How many loads of the page were measured. */
  loads: z.number().int().positive(),
  /** The LCP of the load reported on, in ms. */
  lcp_ms: z.number().nonnegative(),
  /** The LCP of every load, in the order they were made. */
  lcp_ms_of_loads: z.array(z.number().nonnegative()),
  /** The largest element, as `main > img.hero`: its tags, first class names and id. Other elements may have the same. */
  element: z.string().optional(),
  /** The file the element shows. Absent for text. */
  url: z.string().optional(),
  /** Until the server's answer started: redirects, the connection and the server's own work. */
  first_byte_ms: z.number().nonnegative().optional(),
  /** From then until the element's file was asked for. */
  load_delay_ms: z.number().nonnegative().optional(),
  /** The download of that file. */
  load_duration_ms: z.number().nonnegative().optional(),
  /** From then until the element was on the screen. */
  render_delay_ms: z.number().nonnegative().optional(),
  slowest_part: z.enum(["first_byte", "load_delay", "load_duration", "render_delay"]).optional(),
  /** What else may have held the page up, slowest first: at most 5 requests that ended before the largest paint and scripts that kept the page busy, of 50 ms or more. */
  slow: z.array(
    z.object({
      kind: z.enum(["script", "request"]),
      url: z.string(),
      /** For a request, from its start to its end; for a script, how long it ran. */
      ms: z.number().nonnegative(),
      /** The browser draws nothing until this request has ended. */
      blocks_rendering: z.literal(true).optional(),
    }),
  ),
  /** What the times are of, for a reader of the result. */
  note: z.string(),
});

/** Core Web Vitals + supporting page-load metrics. Mirrors the
 *  `PerformanceSignal` interface in `src/agent/signals/performance.ts`,
 *  which is the existing PerformanceObserver-based collector reused
 *  here. Each Web Vital may be `null` when the browser couldn't measure
 *  it (e.g. very fast pages where INP never fires, or pages closed
 *  before LCP settled). */
export const PerformanceMetricsSchema = z.object({
  /** Largest Contentful Paint in ms. Google SEO ranking factor; "good" ≤ 2500. */
  lcp_ms: z.number().nullable(),
  /** Cumulative Layout Shift, unitless. "Good" ≤ 0.1. */
  cls: z.number().nullable(),
  /** Interaction to Next Paint in ms (longest event so far). "Good" ≤ 200. */
  inp_ms: z.number().nullable(),
  /** First Contentful Paint in ms. "Good" ≤ 1800. */
  fcp_ms: z.number().nullable(),
  /** Time to First Byte in ms (responseStart - requestStart). "Good" ≤ 800. */
  ttfb_ms: z.number().nullable(),
  /** DOMContentLoaded event end time relative to navigation start, in ms. */
  dom_content_loaded_ms: z.number().nullable(),
  /** load event end time relative to navigation start, in ms. */
  load_ms: z.number().nullable(),
  /** Counts of resources by initiator type. */
  resources: PerformanceResourceCountsSchema,
  /** Sum of `transferSize` across every resource entry, in bytes. */
  transfer_bytes: z.number().nonnegative(),
  /** Wall-clock time the collector observed, ms since `attach()`. */
  window_ms: z.number().nonnegative(),
  /** Added in 3.0.0: where the time to the largest paint went. Only in a `DiagnoseResult`, whose timings (`lcp_ms`, `fcp_ms`, `ttfb_ms`, `dom_content_loaded_ms`, `load_ms`) are then those of the load it is about. */
  lcp_breakdown: LcpBreakdownSchema.optional(),
});

/** Visual scoring sub-finding — mirrors the shape of `JudgeVerdict`
 *  (one entry per criterion). Kept as its own export so consumers can
 *  walk `diagnostics.visual.verdicts[]` without importing judge schemas. */
export const VisualVerdictSchema = z.object({
  /** Stable id of the criterion (snake_case, e.g. "visual_hierarchy"). */
  criterion_id: z.string().min(1),
  /** Human-readable label (echoed from rubric for self-contained reporting). */
  label: z.string().min(1),
  /** Which built-in rubric this criterion came from. */
  kind: z.enum(["aesthetic", "dark_pattern", "custom"]),
  /** 0..10. Higher is better, regardless of kind (so dark_pattern 10 = no DP). */
  score: z.number().min(0).max(10),
  /** One-sentence rationale grounded in observed evidence. */
  rationale: z.string(),
  /** Quoted text or visual cues the model used. May be empty. */
  evidence: z.array(z.string()).default([]),
});

/** Visual scoring finding — high-signal issue surfaced by the rubric.
 *  Mirrors `JudgeFinding` shape (severity / criterion_id / location / recommendation). */
export const VisualFindingSchema = z.object({
  severity: z.enum(["critical", "high", "medium", "low"]),
  /** Optional cross-link to a verdict.criterion_id; `null` if cross-cutting. */
  criterion_id: z.string().nullable(),
  description: z.string(),
  /** Physical location on screen (e.g. "footer column 2", "hero CTA"). */
  location: z.string().optional(),
  recommendation: z.string(),
});

/** A criterion that got no score because the AI judging could not tell, and
 *  its reason. Only when the caller judged (see `JudgementRequestSchema`). */
export const NotScoredSchema = z.object({
  criterion_id: z.string().min(1),
  reason: z.string(),
});

/** Visual scoring: rubric-based AI scoring of the
 *  primitive's final screenshot. Fields mirror a normalized subset of
 *  `JudgeResult` so any downstream consumer that already understands judge
 *  output can read this verbatim.
 *
 *  Provenance:
 *  - `scored: true` + populated `verdicts/findings` → collector ran and
 *    produced output.
 *  - `scored: false` + `skip_reason` → collector was wired but skipped
 *    (e.g. `visualScoring: 'off'`, missing API key, daily cost cap hit,
 *    no goal supplied in `'auto'` mode). */
export const VisualScoringSchema = z.object({
  /** True when the AI scoring call actually executed. False when skipped. */
  scored: z.boolean(),
  /** When `scored=false`, machine-readable reason. Omitted when `scored=true`. */
  skip_reason: z
    .enum([
      "config_off",
      "no_goal",
      "no_api_key",
      "cost_cap",
      "no_screenshot",
      "vision_error",
    ])
    .optional(),
  /** Which rubric(s) fed the scoring call. Order-preserving. */
  rubrics: z.array(z.enum(["aesthetic", "dark_pattern", "custom"])).default([]),
  /** Per-criterion scores. Empty array when `scored=false`. */
  verdicts: z.array(VisualVerdictSchema).default([]),
  /** High-signal findings called out by the rubric. */
  findings: z.array(VisualFindingSchema).default([]),
  /** Added in 3.0.0. The criteria that could not be judged. They have no
   *  verdict and do not count in `overall_score`. */
  not_scored: z.array(NotScoredSchema).optional(),
  /** Mean of verdict scores (null when no verdicts or scored=false). */
  overall_score: z.number().min(0).max(10).nullable(),
  /** Free-form summary (≤ 2 sentences) of the dominant issue. Null on skip. */
  summary: z.string().nullable(),
  /** Vision model identifier used for the scoring call. */
  model: z.string().optional(),
  /** Cost of the vision call in USD. 0 when skipped. */
  cost_usd: z.number().nonnegative().default(0),
  /** Wall-clock duration of the scoring call in ms. 0 when skipped. */
  duration_ms: z.number().nonnegative().default(0),
});

/** One entry of `DiagnosticsSchema.failures`: a request that was answered
 *  with a status of 400 or above, or got no answer. */
export const FailedRequestSchema = z.object({
  /** The first 160 characters of the address. */
  url: z.string(),
  /** Absent for GET. */
  method: z.string().optional(),
  /** Present when the request was answered. */
  status: z.number().int().optional(),
  /** Why there was no answer (e.g. "net::ERR_CONNECTION_REFUSED"). */
  error: z.string().optional(),
  /** A rule of the call (`mocks`) made it fail. */
  mocked: z.literal(true).optional(),
});

export const DiagnosticsSchema = z.object({
  /** Provenance: when did the collectors run.
   *  - `'always'`: collectors ran unconditionally. ADR-034 default.
   *  - `'on_failure'`: collectors ran only because the primitive failed
   *    (reserved for future opt-in performance modes; not used in v1.3.0). */
  collected_at: z.enum(["always", "on_failure"]).default("always"),
  popups: z.array(PopupSnapshotSchema).optional(),
  network: NetworkLogSchema.optional(),
  cookies: z.array(CookieSchema).optional(),
  /** Number of cookies in the browser context when the snapshot was
   *  taken. Absent on payloads written before 2.0.0. */
  cookie_count: z.number().int().nonnegative().optional(),
  storage: StorageSnapshotSchema.optional(),
  performance: PerformanceMetricsSchema.optional(),
  visual: VisualScoringSchema.optional(),
  /** Added in 3.0.0, with `failures` and `file`: in place of the fields
   *  above in the MCP replies of `see` and `act`, unless the call or the
   *  server asks for the full diagnostics. One line of counts, such as
   *  "network 23 requests, 2 failed; cookies 4; load 812 ms, LCP 640 ms";
   *  what there was none of is left out. */
  summary: z.string().optional(),
  /** The first failed requests, each once. Absent when none failed. */
  failures: z.array(FailedRequestSchema).optional(),
  /** Path of the JSON file with the full diagnostics. */
  file: z.string().optional(),
});

// ─────────────────────────────────────────────────────────────
// Leaf schemas — match shapes already exported by core/types.ts
// ─────────────────────────────────────────────────────────────

export const ConsoleErrorSchema = z.object({
  type: z.enum(["console", "pageerror", "requestfailed"]),
  text: z.string(),
  location: z.string().optional(),
  timestamp: z.string(),
});

export const DimensionScoreSchema = z.object({
  dimension: z.string(),
  score: z.number().min(0).max(10),
  justification: z.string(),
});

/** A dimension the walk of an audit did not show enough of to score. */
export const DimensionNotScoredSchema = z.object({
  dimension: z.string(),
  reason: z.string(),
});

/** Who scored an audit: a model PixelCheck paid for (also when absent), or the AI that called it. */
const JudgedByField = z.enum(["caller", "model"]).optional();

export const IssueSchema = z.object({
  severity: z.enum(["critical", "high", "medium", "low"]),
  step_id: z.string().optional(),
  dimension: z.string().optional(),
  description: z.string(),
  screenshot: z.string().optional(),
  recommendation: z.string(),
  // WCAG attribution for accessibility issues. Absent on
  // vision-critic and other non-a11y issues. See src/core/wcag.ts.
  wcag_level: z.enum(["A", "AA", "AAA"]).optional(),
  wcag_criterion: z.string().optional(),
});

const StepTypeEnum = z.enum([
  "visit",
  "act",
  "extract",
  "observe",
  "wait_for",
  "assert_visual",
  "assert_dom",
  "assert_a11y",
  "check_email",
  "screenshot",
  "computer_use",
  "custom",
]);

export const StepResultSchema = z.object({
  step_id: z.string(),
  step_type: StepTypeEnum,
  status: z.enum(["pass", "fail", "warn", "skip"]),
  duration_ms: z.number().nonnegative(),
  screenshot: z.string().optional(),
  screenshot_sha256: z.string().optional(),
  // `output` is intentionally unknown — varies by step type.
  output: z.unknown().optional(),
  error: z.string().optional(),
  console_errors: z.array(ConsoleErrorSchema).optional(),
  retries_used: z.number().int().nonnegative(),
  execution_method: z
    .enum(["stagehand", "selector_hint", "instruction_mutation", "computer_use"])
    .optional(),
  signals: z
    .object({
      network: z.unknown().optional(),
      performance: z.unknown().optional(),
      errors: z.unknown().optional(),
      interaction: z.unknown().optional(),
    })
    .optional(),
});

const AgentSummarySchema = z.object({
  mode: z.literal("autonomous"),
  plan_count: z.number().int().nonnegative(),
  total_actions: z.number().int().nonnegative(),
  criteria_met: z.array(z.string()),
  criteria_missed: z.array(z.string()),
  convergence_reason: z.enum([
    "goal_met",
    "budget_exceeded",
    "max_actions",
    "max_replans",
    "no_progress",
    "error",
  ]),
});

export const ScenarioRunResultSchema = z.object({
  scenario_id: z.string(),
  scenario_name: z.string(),
  persona_id: z.string(),
  persona_display_name: z.string(),
  started_at: z.string(),
  finished_at: z.string(),
  duration_ms: z.number().nonnegative(),
  status: z.enum(["pass", "pass_with_issues", "fail"]),
  fingerprint_id: z.string(),
  steps: z.array(StepResultSchema),
  scores: z.array(DimensionScoreSchema),
  overall_score: z.number(),
  issues: z.array(IssueSchema),
  artifacts: z.object({
    video: z.string().optional(),
    har: z.string().optional(),
    console_log: z.string().optional(),
    storage_state: z.string().optional(),
  }),
  cost_usd: z.number().nonnegative(),
  agent_summary: AgentSummarySchema.optional(),
  /** Added in 3.0.0. Dimensions the AI that did the audit could not judge. They do not count in `overall_score`. */
  not_scored: z.array(DimensionNotScoredSchema).optional(),
});

/** What the network guard did in a run that asked for it. */
export const NetworkGuardSummarySchema = z.object({
  status: z.enum(["on", "partial", "off"]),
  allowed: z.array(z.string()).optional(),
  blocked: z.array(
    z.object({
      address: z.string(),
      reason: z.string(),
      resolved_to: z.string().optional(),
      requests: z.number().int().positive(),
      allow_hosts_entry: z.string().optional(),
      scenario_id: z.string(),
      persona_id: z.string(),
    }),
  ),
  requests_not_listed: z.number().int().positive().optional(),
  notes: z.array(z.string()).optional(),
});

export const AuditRunSchema = z.object({
  schema_version: SchemaVersionField,
  run_id: z.string(),
  project_name: z.string(),
  base_url: z.string(),
  started_at: z.string(),
  finished_at: z.string(),
  duration_ms: z.number().nonnegative(),
  results: z.array(ScenarioRunResultSchema),
  /** Added in 3.0.0. */
  not_run: z
    .array(
      z.object({
        scenario_id: z.string(),
        scenario_name: z.string(),
        persona_id: z.string(),
        persona_display_name: z.string(),
        reason: z.string(),
      }),
    )
    .optional(),
  summary: z.object({
    // Optional, not required: reports written before schema 1.4.0 do not
    // carry it, and a required field would make every one of them fail to
    // parse. Absent means unknown, not zero.
    planned: z.number().int().nonnegative().optional(),
    total: z.number().int().nonnegative(),
    pass: z.number().int().nonnegative(),
    pass_with_issues: z.number().int().nonnegative(),
    fail: z.number().int().nonnegative(),
    total_cost_usd: z.number().nonnegative(),
    total_issues: z.number().int().nonnegative(),
    critical_issues: z.number().int().nonnegative(),
  }),
  config: ProjectConfigSchema,
  network_guard: NetworkGuardSummarySchema.optional(),
  /** Added in 3.0.0. */
  judged_by: JudgedByField,
  redact_patterns: z.array(z.string()).optional(),
});

// ─────────────────────────────────────────────────────────────
// Critic — public projection of CriticResult
//
// `raw` (Anthropic VisionResponse) is intentionally `z.unknown()` so we
// don't pin SDK-internal shape into our public contract.
// ─────────────────────────────────────────────────────────────

const VisionVerdictSchema = z.object({
  scores: z
    .array(
      z.object({
        dimension: z.string(),
        score: z.number().min(0).max(10),
        justification: z.string(),
      }),
    )
    .default([]),
  issues: z
    .array(
      z.object({
        severity: z.enum(["critical", "high", "medium", "low"]),
        dimension: z.string().optional(),
        description: z.string(),
        recommendation: z.string(),
      }),
    )
    .default([]),
  passed: z.boolean().optional(),
  violations: z
    .array(
      z.object({
        text: z.string(),
        location: z.string().optional(),
      }),
    )
    .optional(),
});

export const CriticResultSchema = z.object({
  schema_version: SchemaVersionField,
  verdict: VisionVerdictSchema,
  scores: z.array(DimensionScoreSchema),
  issues: z.array(IssueSchema),
  costUsd: z.number().nonnegative(),
  raw: z.unknown().optional(),
});

// ─────────────────────────────────────────────────────────────
// Calibration — gate result + full report
// ─────────────────────────────────────────────────────────────

export const GateResultSchema = z.object({
  schema_version: SchemaVersionField,
  passed: z.boolean(),
  violations: z.array(z.string()),
  computed: z.object({
    mean_agreement: z.number(),
    mean_max_distance: z.number(),
    fully_aligned_rate: z.number(),
  }),
});

const DimensionAgreementSchema = z.object({
  dimension: z.string(),
  critic_score: z.number().nullable(),
  expected_min: z.number(),
  expected_max: z.number(),
  in_range: z.boolean(),
  distance: z.number(),
});

const SampleAgreementSchema = z.object({
  sample_id: z.string(),
  description: z.string(),
  tags: z.array(z.string()),
  per_dimension: z.array(DimensionAgreementSchema),
  agreement_rate: z.number(),
  max_distance: z.number(),
  issue_check: z.object({
    passed: z.boolean(),
    detail: z.string(),
  }),
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  error: z.string().optional(),
});

export const CalibrationReportSchema = z.object({
  schema_version: SchemaVersionField,
  tag: z.string(),
  model: z.string(),
  started_at: z.string(),
  finished_at: z.string(),
  total_samples: z.number().int().nonnegative(),
  fully_aligned: z.number().int().nonnegative(),
  dimensions_aligned: z.number().int().nonnegative(),
  mean_agreement: z.number(),
  mean_max_distance: z.number(),
  per_dimension_stats: z.record(z.string(), 
    z.object({
      count: z.number().int().nonnegative(),
      in_range: z.number().int().nonnegative(),
      in_range_rate: z.number(),
      avg_distance: z.number(),
    }),
  ),
  samples: z.array(SampleAgreementSchema),
  total_cost_usd: z.number().nonnegative(),
  /** Added in 3.0.0. Samples that got no score, and report files that could
   *  not be written, with the reason. */
  warnings: z.array(z.string()).optional(),
});

// ─────────────────────────────────────────────────────────────
// Benchmark — task result + report
// ─────────────────────────────────────────────────────────────

const TaskCheckSchema = z
  .object({
    type: z.string(),
    passed: z.boolean(),
    detail: z.string().optional(),
  })
  .passthrough();

const TaskEvalResultSchema = z.object({
  passed: z.boolean(),
  per_check: z.array(TaskCheckSchema),
  score: z.number(),
});

export const BenchmarkTaskResultSchema = z.object({
  schema_version: SchemaVersionField,
  task_id: z.string(),
  intent: z.string(),
  difficulty: z.enum(["easy", "medium", "hard"]).optional(),
  tags: z.array(z.string()),
  passed: z.boolean(),
  score: z.number(),
  eval_detail: TaskEvalResultSchema,
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  final_url: z.string(),
  convergence_reason: z.string(),
  error: z.string().optional(),
});

export const BenchmarkReportSchema = z.object({
  schema_version: SchemaVersionField,
  tag: z.string(),
  started_at: z.string(),
  finished_at: z.string(),
  total_tasks: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  pass_at_1: z.number(),
  by_difficulty: z.record(z.string(), 
    z.object({
      total: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      pass_rate: z.number(),
    }),
  ),
  by_tag: z.record(z.string(), 
    z.object({
      total: z.number().int().nonnegative(),
      passed: z.number().int().nonnegative(),
      pass_rate: z.number(),
    }),
  ),
  total_cost_usd: z.number().nonnegative(),
  avg_cost_usd: z.number().nonnegative(),
  avg_duration_ms: z.number().nonnegative(),
  p50_duration_ms: z.number().nonnegative(),
  p95_duration_ms: z.number().nonnegative(),
  tasks: z.array(BenchmarkTaskResultSchema),
  config_summary: z.object({
    cost_mode: z.string(),
    planner: z.string(),
    navigator: z.string(),
    navigator_economy: z.string(),
  }),
  network_guard: NetworkGuardSummarySchema.optional(),
  /** Added in 3.0.0. Report files that could not be written, and why. */
  warnings: z.array(z.string()).optional(),
});

// ─────────────────────────────────────────────────────────────
// Instruction mutation
// ─────────────────────────────────────────────────────────────

export const MutationResultSchema = z.object({
  schema_version: SchemaVersionField,
  type: z.enum(["rephrase", "decompose", "specific"]),
  instructions: z.array(z.string()),
});

// ─────────────────────────────────────────────────────────────
// MCP tool result envelopes (the JSON shape inside ToolResult.content[0].text)
// ─────────────────────────────────────────────────────────────

// `status` on the two preset envelopes is the audit VERDICT (did the page
// pass?). Whether the run itself worked is a separate question:
// `execution_failed: true` means it crashed, timed out or lacked a
// required key, so the verdict and counts describe an incomplete run.
// A run that completed and found serious problems is `status: "fail"`
// with `execution_failed` absent or false. All of these fields are
// optional; payloads written before 2.0.0 omit them.

export const AuditUrlResultSchema = z.object({
  schema_version: SchemaVersionField,
  status: z.enum(["pass", "pass_with_issues", "fail"]).optional(),
  overall_score: z.number().optional(),
  cost_usd: z.number().nonnegative(),
  issues: z.number().int().nonnegative(),
  critical_issues: z.number().int().nonnegative(),
  /** Optional since 3.0.0, with the one after it: left out, with a warning,
   *  when the file could not be written. */
  report_json: z.string().optional(),
  report_html: z.string().optional(),
  /** True when the run did not complete (crash, timeout, missing key). */
  execution_failed: z.boolean().optional(),
  /** Why the run did not complete, first line first. */
  error: z.string().optional(),
  /** A screenshot of the page at the point of failure, when one exists. */
  screenshot_path: z.string().optional(),
  /** Non-fatal degradations, e.g. video recording skipped because ffmpeg
   *  is missing. One human-readable line each. */
  warnings: z.array(z.string()).optional(),
  /** Added in 3.0.0. `caller`: the AI that called did the audit; no model was paid. */
  judged_by: JudgedByField,
  /** Added in 3.0.0. Dimensions the caller could not judge; not in `overall_score`. */
  not_scored: z.array(DimensionNotScoredSchema).optional(),
});

export const ExploreUrlResultSchema = z.object({
  schema_version: SchemaVersionField,
  status: z.enum(["pass", "pass_with_issues", "fail"]).optional(),
  convergence: z
    .enum(["goal_met", "budget_exceeded", "max_actions", "max_replans", "no_progress", "error"])
    .optional(),
  criteria_met: z.array(z.string()).optional(),
  criteria_missed: z.array(z.string()).optional(),
  total_actions: z.number().int().nonnegative().optional(),
  cost_usd: z.number().nonnegative(),
  /** True when the run did not complete (crash, timeout, missing key). */
  execution_failed: z.boolean().optional(),
  /** Why the run did not complete, first line first. */
  error: z.string().optional(),
  /** A screenshot of the page at the point of failure, when one exists. */
  screenshot_path: z.string().optional(),
  /** Written report, same meaning as on AuditUrlResult. */
  report_json: z.string().optional(),
  report_html: z.string().optional(),
  /** Added in 3.0.0, with the two after it. As on AuditUrlResult. */
  judged_by: JudgedByField,
  not_scored: z.array(DimensionNotScoredSchema).optional(),
  warnings: z.array(z.string()).optional(),
});

/**
 * What `audit_url` and `explore_url` return when the AI that called does the
 * audit: it walks the site in the session named here, where each call is
 * recorded as a step, and sends its verdict in a second call.
 */
export const AuditBriefSchema = z.object({
  schema_version: SchemaVersionField,
  schema: z.literal("AuditBrief"),
  status: z.literal("awaiting_walkthrough"),
  /** Names this audit in the call with the verdict. */
  audit_id: z.string().regex(/^[0-9a-f]{16}$/),
  /** The browser session to walk the site in. */
  session: z.string(),
  url: z.string(),
  goal: z.string(),
  how_to: z.string(),
  /** Whose eyes to look through. Never holds its test accounts. */
  persona: z.object({
    id: z.string(),
    display_name: z.string(),
    locale: z.string(),
    timezone: z.string(),
    device: z.string(),
    viewport: z.string().optional(),
    mental_model: z.string(),
    critical_concerns: z.array(z.string()),
  }),
  /** The only sites the session opens. */
  sites: z.array(z.string()),
  /** What to score, and what a 0 and a 10 are like. */
  dimensions: z.array(z.object({ id: z.string(), what_to_look_for: z.string(), "0": z.string(), "10": z.string() })),
  criteria: z.array(z.object({ id: z.string(), description: z.string(), decided_by: z.enum(["pixelcheck", "you"]) })),
  /** JSON Schema of `verdict`. */
  verdict_format: z.record(z.string(), z.unknown()),
  limits: z.object({ min_steps: z.number().int(), max_steps: z.number().int(), expires_at: z.string() }),
  /** The steps recorded so far, when there are any. */
  steps: z
    .array(
      z.object({ id: z.string(), tool: z.enum(["see", "act"]), did: z.array(z.string()), status: z.enum(["ok", "error"]), screenshot: z.boolean() }),
    )
    .optional(),
  cost_usd: z.number().nonnegative(),
});

export const CalibrateCriticResultSchema = z.object({
  schema_version: SchemaVersionField,
  passed: z.boolean(),
  violations: z.array(z.string()),
  mean_agreement: z.number(),
  mean_max_distance: z.number(),
  fully_aligned_rate: z.number(),
  total_cost_usd: z.number().nonnegative(),
  report_dir: z.string(),
  /** Added in 3.0.0. Samples that got no score, and report files that could
   *  not be written, with the reason. */
  warnings: z.array(z.string()).optional(),
});

// ─────────────────────────────────────────────────────────────
// `see` primitive
// ─────────────────────────────────────────────────────────────

export const SeeDomSchema = z.object({
  interactive_count: z.number().int().nonnegative(),
  headings: z.array(z.string()).optional(),
  summary: z.string(),
  text_excerpt: z.string().optional(),
  /** Origins of other sites, whose frames hold a part of the two above. */
  frames: z.array(z.string()).optional(),
});

export const SeeConsoleSchema = z.object({
  errors_count: z.number().int().nonnegative(),
  errors: z.array(ConsoleErrorSchema),
});

export const SeeScreenshotSchema = z.object({
  path: z.string(),
  sha256: z.string().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  bytes: z.number().int().positive().optional(),
});

/** The image in an MCP reply, when the call asked for one. Not set by the
 *  library. `y` and `rows` say which rows of the screenshot it shows;
 *  `width` and `height` are its own size. */
export const InlineImageSchema = z.object({
  part: z.number().int().positive(),
  parts: z.number().int().positive(),
  y: z.number().int().nonnegative(),
  rows: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

/** The part of the page a close-up shows, in page pixels from the top left,
 *  and how much larger than on the page it is. `note` says why it shows less
 *  than was asked for, or is smaller. */
export const ZoomSchema = z.object({
  selector: z.string().optional(),
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  scale: z.number().positive(),
  note: z.string().optional(),
});

/** Page geometry measured after load. `scroll_width` is the larger of the
 *  scroll widths of `html` and `body`, so content cut off by
 *  `overflow-x: hidden` counts the same whether that is set on `html`, on
 *  `body` or on both. `horizontal_overflow` is
 *  `scroll_width > viewport_width`: content wider than the viewport, the
 *  usual sign of a layout that breaks on narrow screens.
 *  `horizontal_scrollable`, there only when the page overflows, says whether
 *  a visitor can scroll sideways to the rest: false when `overflow-x: hidden`
 *  or `clip` cuts it off. When the page overflows, or a full-page
 *  capture came out wider than the viewport at the page's pixel ratio,
 *  `viewport_screenshot` holds a capture of just the visible viewport,
 *  which shows what a visitor actually sees, where a full-page capture is
 *  stretched to the overflowing width. */
export const PageLayoutSchema = z.object({
  viewport_width: z.number().int().positive(),
  scroll_width: z.number().int().nonnegative(),
  horizontal_overflow: z.boolean(),
  horizontal_scrollable: z.boolean().optional(),
  viewport_screenshot: SeeScreenshotSchema.optional(),
});

/** Set to true when the page had not settled within the wait budget, so
 *  the capture may be missing content that was still loading, or when the
 *  page changed (its address, its title or its content) between the
 *  screenshot and the reads that follow it, so the screenshot, title, text
 *  and layout may not show the same page. Absent means neither happened,
 *  or the payload predates 2.0.0. */
const MayStillBeLoadingField = z.boolean().optional();

/** Added in 5.0.0. Set when the page the call read is not what a visitor
 *  would come for: a CAPTCHA in its place (`captcha`), a check of the
 *  browser that had not ended after 15 s (`bot_check`), a page that says
 *  access was refused (`blocked`), nothing at all (`blank`), or the
 *  browser's own page for one that did not load (`not_loaded`). With
 *  `captcha_in_form` it is an ordinary page with a CAPTCHA next to its form.
 *  `evidence` says what it was told by, two signs at least, or why a page
 *  is blank or did not load. */
const PageProblemField = z
  .object({
    kind: z.enum(["captcha", "bot_check", "blocked", "captcha_in_form", "blank", "not_loaded"]),
    evidence: z.array(z.string()).min(1),
  })
  .optional();

/** Added in 3.0.0. The kind of a failure the caller has to act on in its
 *  own way, next to the `error` that says what happened:
 *  `timeout_maybe_applied` (the action's time ran out after it was sent to
 *  the page: look at the page, do not repeat it) and `session_lost` (the
 *  browser of the session is gone, with its tabs). Absent for any other
 *  failure. More codes may be added, so read an unknown one as a failure
 *  that `error` explains. */
const ErrorCodeField = z.string().optional();

/** What the page looks like it is doing, as the vision model reads the
 *  screenshot. `see` sets it only when it was given a goal. */
export const VisualStateSchema = z.enum(["loading", "ready", "error", "empty", "partial"]);

/** A cell of a 3x3 grid laid over the viewport. */
export const ViewportRegionSchema = z.enum([
  "top-left",
  "top-center",
  "top-right",
  "center-left",
  "center",
  "center-right",
  "bottom-left",
  "bottom-center",
  "bottom-right",
]);

/** An interactive element the vision model picked out of the screenshot,
 *  with the grid cell its center falls in. `obscured` is true when a
 *  pop-up, overlay or banner partly covers it. */
export const KeyElementSchema = z.object({
  label: z.string().min(1),
  type: z.string().min(1),
  region: ViewportRegionSchema,
  obscured: z.boolean().optional(),
});

/** At most this many key elements are returned. */
export const KEY_ELEMENTS_MAX = 5;

/** Added in 3.0.0. The rules (`mocks`) that answered requests in place of
 *  the server, each as `<method> <url> → <answer>`: made-up data, to be told
 *  from the site's own. */
export const MocksReportSchema = z.object({
  /** Every rule in use, in order. */
  active: z.array(z.string()),
  /** What they answered in this call, by rule and method. */
  used: z.array(z.object({ rule: z.string(), method: z.string(), count: z.number().int().positive() })),
  /** The rules that answered nothing in this call. */
  unused: z.array(z.string()),
  withheld: z.array(z.string()).optional(),
});

/** Added in 3.0.0. Set when the browser had no network connection at the end of the call. */
const OfflineField = z.literal(true).optional();

/** Added in 3.0.0. The page's controls by number, asked for with `refs`. */
export const SeeRefsSchema = z.object({
  /** Visible, usable controls found, in frames and open shadow roots too. */
  total: z.number().int().nonnegative(),
  /** One per line: `[e3] textbox "Email" (empty)`, `*` before a new one's
   *  number. Past 200, the first 160 and the last 40. Never a field's value. */
  list: z.string(),
  /** All of them, when `list` leaves some out. */
  file: z.string().optional(),
  /** Origins of other sites whose frames hold some of them. */
  frames: z.array(z.string()).optional(),
  /** Why there is no list. */
  error: z.string().optional(),
});

/** Added in 3.0.0. The browser the page was opened in. Absent for Chromium. */
const BrowserField = z.enum(OTHER_BROWSERS as [OtherBrowser, ...OtherBrowser[]]).optional();

export const SeeResultSchema = z.object({
  schema_version: SchemaVersionField,
  url_input: z.string().optional(),
  url_final: z.string(),
  title: z.string(),
  loaded_at: z.string().optional(),
  status: z.enum(["ok", "error"]),
  error: z.string().optional(),
  error_code: ErrorCodeField,
  browser: BrowserField,
  dom: SeeDomSchema.nullable(),
  console: SeeConsoleSchema.nullable(),
  screenshot: SeeScreenshotSchema.nullable(),
  /** Added in 3.0.0. In an MCP reply that holds the screenshot as an image. */
  inline_image: InlineImageSchema.optional(),
  /** Added in 3.0.0. What the screenshot shows, when `see` was asked for a close-up. */
  zoom: ZoomSchema.optional(),
  refs: SeeRefsSchema.optional(),
  layout: PageLayoutSchema.optional(),
  mocks: MocksReportSchema.optional(),
  offline: OfflineField,
  may_still_be_loading: MayStillBeLoadingField,
  page_problem: PageProblemField,
  /** Added in 3.0.0. File names of the downloads that started, at most five. No file is saved. */
  downloads: z.array(z.string()).optional(),
  /** Added in 3.0.0. PixelCheck's own words on how the page opened, or on its downloads. */
  warning: z.string().optional(),
  note: z.string().nullable(),
  /** Added in 3.0.0. In an MCP reply to a call with a goal that no model
   *  answered: the question, for the AI that made the call to answer. */
  goal_for_caller: z.string().optional(),
  /** Added in 2.1.0. Set only when `see` was given a goal and the vision
   *  model's answer named one of the five states. */
  visual_state: VisualStateSchema.optional(),
  /** Added in 2.1.0. Set only when `see` was given a goal and the vision
   *  model named at least one well-formed element. */
  key_elements: z.array(KeyElementSchema).min(1).max(KEY_ELEMENTS_MAX).optional(),
  persona_id: z.string().optional(),
  artifacts_dir: z.string().optional(),
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  /** Result-cache annotation. Absent when caching is not applicable. */
  cache: ResultCacheMetaSchema.optional(),
  /** Multi-dimensional audit diagnostics (ADR-034). Optional since
   *  1.3.0; filled by the whitebox, performance and visual collectors.
   *  Absent when no collector ran (e.g. v1.2.x payload). */
  diagnostics: DiagnosticsSchema.optional(),
});

// ─────────────────────────────────────────────────────────────
// `act` primitive
// ─────────────────────────────────────────────────────────────

const WaitForLiteralSchema = z.enum(["load", "domcontentloaded", "networkidle"]);

const WaitForSelectorObjSchema = z.object({
  type: z.literal("selector"),
  selector: z.string(),
});

const WaitForSchema = z.union([WaitForLiteralSchema, WaitForSelectorObjSchema]);

/** One kind of step, with what any step can say about the dialogs that open during it. */
const actStep = <T extends z.ZodRawShape>(shape: T) =>
  z.object({
    ...shape,
    on_dialog: z.enum(["accept", "dismiss"]).optional(),
    prompt_text: z.string().optional(),
  });

export const ActStepSchema = z.discriminatedUnion("type", [
  actStep({
    type: z.literal("goto"),
    url: z.string(),
    wait_for: WaitForSchema.optional(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("click"),
    selector: z.string(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("fill"),
    selector: z.string(),
    value: z.string(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("fill_secret"),
    selector: z.string(),
    secret: z.string(),
    field: z.enum(["password", "username"]),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("press"),
    key: z.string(),
    selector: z.string().optional(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("hover"),
    selector: z.string(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("select"),
    selector: z.string(),
    label: z.union([z.string(), z.array(z.string())]).optional(),
    value: z.union([z.string(), z.array(z.string())]).optional(),
    index: z.union([z.number(), z.array(z.number())]).optional(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("upload"),
    selector: z.string(),
    files: z.array(z.string()),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("drag"),
    from: z.string(),
    to: z.string(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("tab"),
    do: z.enum(["list", "switch", "close"]),
    index: z.number().int().nonnegative().optional(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("back"),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("offline"),
    offline: z.boolean().optional(),
  }),
  actStep({
    type: z.literal("wait"),
    ms: z.number().int().nonnegative(),
  }),
  actStep({
    type: z.literal("wait_for"),
    selector: z.string(),
    state: z.enum(["visible", "attached", "hidden"]).optional(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  actStep({
    type: z.literal("scroll"),
    selector: z.string().optional(),
    delta_y: z.number().optional(),
    to_bottom: z.boolean().optional(),
  }),
  actStep({
    type: z.literal("screenshot"),
    label: z.string().optional(),
    full_page: z.boolean().optional(),
  }),
  actStep({
    type: z.literal("act"),
    instruction: z.string(),
  }),
  actStep({
    type: z.literal("note"),
    goal: z.string(),
  }),
]);

export const ActStepResultSchema = z.object({
  index: z.number().int().nonnegative(),
  type: z.enum([
    "goto",
    "click",
    "fill",
    "fill_secret",
    "press",
    "hover",
    "select",
    "upload",
    "drag",
    "tab",
    "back",
    "offline",
    "wait",
    "wait_for",
    "scroll",
    "screenshot",
    "act",
    "note",
  ]),
  status: z.enum(["ok", "error", "skipped"]),
  duration_ms: z.number().nonnegative(),
  error: z.string().optional(),
  error_code: ErrorCodeField,
  screenshot: SeeScreenshotSchema.optional(),
  note: z.string().optional(),
  /** The page's address after the step, credentials redacted. Present only
   *  when that address changed during the step. */
  navigated_to: z.string().optional(),
  output: z.unknown().optional(),
  cost_usd: z.number().nonnegative().optional(),
});

/** What became of `save_test`: a Playwright test of the steps, or why there is none. Added in 3.0.0. */
export const SavedTestSchema = z.object({
  saved: z.boolean(),
  /** From the project folder. */
  file: z.string(),
  /** Why there is no file. */
  reason: z.string().optional(),
  /** Environment variables to set before the test runs, each in place of a secret, and what each holds. */
  env: z.array(z.object({ name: z.string(), value: z.string() })).optional(),
  /** Why the test is marked `test.fixme`, and so is not run. */
  fixme: z.array(z.string()).optional(),
  notes: z.array(z.string()).optional(),
});

export const ActResultSchema = z.object({
  schema_version: SchemaVersionField,
  url_input: z.string().optional(),
  url_final: z.string(),
  title: z.string(),
  started_at: z.string().optional(),
  finished_at: z.string().optional(),
  status: z.enum(["ok", "error"]),
  error: z.string().optional(),
  error_code: ErrorCodeField,
  browser: BrowserField,
  engine: z.enum(["playwright", "stagehand"]),
  steps: z.array(ActStepResultSchema),
  dom: SeeDomSchema.nullable(),
  console: SeeConsoleSchema.nullable(),
  screenshot: SeeScreenshotSchema.nullable(),
  /** Added in 3.0.0. In an MCP reply that holds the screenshot as an image. */
  inline_image: InlineImageSchema.optional(),
  layout: PageLayoutSchema.optional(),
  mocks: MocksReportSchema.optional(),
  offline: OfflineField,
  may_still_be_loading: MayStillBeLoadingField,
  page_problem: PageProblemField,
  saved_test: SavedTestSchema.optional(),
  persona_id: z.string().optional(),
  artifacts_dir: z.string().optional(),
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  /**
   * Result-cache annotation. Always optional and never `hit:true`
   * for `act` because state-changing steps are not cacheable; the field
   * is included for envelope uniformity across primitives.
   */
  cache: ResultCacheMetaSchema.optional(),
  /** Multi-dimensional audit diagnostics (ADR-034). See SeeResult. */
  diagnostics: DiagnosticsSchema.optional(),
});

// ─────────────────────────────────────────────────────────────
// `extract` primitive
//
// `data` is `z.unknown()` because the shape is caller-defined: the user
// hands us a JSON Schema describing what they want, the primitive converts
// it to a Zod schema for Stagehand's `extract()`, and the LLM returns a
// matching object. The result envelope here pins the surrounding metadata
// (engine, dom, console, screenshot, cost) but cannot pin `data` itself
// without copying the user's schema across the wire — out of scope for v1.
//
// `schema_used` echoes the JSON Schema the caller passed so downstream
// consumers can re-validate locally against the same contract. It is
// intentionally `z.unknown()` (Draft 7 schemas are JSON, not a Zod shape
// we want to bake into our own contract — that would couple our SemVer
// to JSON Schema's evolution).
// ─────────────────────────────────────────────────────────────

export const ExtractResultSchema = z.object({
  schema_version: SchemaVersionField,
  url_input: z.string().optional(),
  url_final: z.string(),
  title: z.string(),
  loaded_at: z.string().optional(),
  status: z.enum(["ok", "error"]),
  error: z.string().optional(),
  /** `caller` was added in 3.0.0: the AI that called the tool found the data. */
  engine: z.enum(["stagehand", "caller"]),
  data: z.unknown().optional(),
  schema_used: z.unknown().optional(),
  instruction_used: z.string().optional(),
  selector_used: z.string().optional(),
  dom: SeeDomSchema.nullable(),
  console: SeeConsoleSchema.nullable(),
  screenshot: SeeScreenshotSchema.nullable(),
  layout: PageLayoutSchema.optional(),
  may_still_be_loading: MayStillBeLoadingField,
  page_problem: PageProblemField,
  persona_id: z.string().optional(),
  artifacts_dir: z.string().optional(),
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  /** Result-cache annotation. Absent when caching is not applicable. */
  cache: ResultCacheMetaSchema.optional(),
  /** Multi-dimensional audit diagnostics (ADR-034). See SeeResult. */
  diagnostics: DiagnosticsSchema.optional(),
});

// ─────────────────────────────────────────────────────────────
// `judge` primitive
//
// Single-page rubric-driven critic. Captures (or accepts) a page snapshot,
// runs one vision call against the chosen rubric(s), and returns a
// structured verdict — per-criterion score (0..10) plus issue-level
// findings (severity / dimension / location / recommendation).
//
// Rubric framing (caller-supplied criteria) lets the same engine evaluate
// aesthetic quality, dark-pattern risk, brand cohesion, or any custom
// rubric without retraining the prompt: the rubric is a
// machine-checkable contract emitted into the system prompt.
// ─────────────────────────────────────────────────────────────

export const JudgeRubricKindSchema = z.enum(["aesthetic", "dark_pattern", "custom"]);

export const JudgeCriterionSpecSchema = z.object({
  /** Stable id (snake_case). Used as the join key in CompareResult. */
  id: z.string().min(1),
  /** Human-readable label shown in reports. */
  label: z.string().min(1),
  /** What this criterion measures (single sentence). */
  description: z.string().min(1),
  /** Provenance: which built-in rubric (or `custom`) emitted this criterion. */
  kind: JudgeRubricKindSchema,
});

export const JudgeVerdictSchema = z.object({
  /** Echoes JudgeCriterionSpec.id so consumers can join back to the rubric. */
  criterion_id: z.string().min(1),
  /** 0..10. Higher is better, regardless of kind (so dark_pattern 10 = no DP). */
  score: z.number().min(0).max(10),
  /** One-sentence rationale grounded in observed evidence. */
  rationale: z.string(),
  /** Quoted text or visual cues the model used. Free-form, may be empty. */
  evidence: z.array(z.string()).default([]),
});

export const JudgeFindingSchema = z.object({
  severity: z.enum(["critical", "high", "medium", "low"]),
  /** Optional cross-link to a criterion id; `null` if cross-cutting. */
  criterion_id: z.string().nullable(),
  description: z.string(),
  /** Physical location on screen (e.g. "footer column 2", "hero CTA"). */
  location: z.string().optional(),
  recommendation: z.string(),
});

export const JudgeResultSchema = z.object({
  schema_version: SchemaVersionField,
  url_input: z.string().optional(),
  url_final: z.string(),
  title: z.string(),
  loaded_at: z.string().optional(),
  status: z.enum(["ok", "error"]),
  error: z.string().optional(),
  /** Which rubric(s) were applied. Order-preserving for trace fidelity. */
  rubrics: z.array(JudgeRubricKindSchema),
  criteria: z.array(JudgeCriterionSpecSchema),
  verdicts: z.array(JudgeVerdictSchema),
  findings: z.array(JudgeFindingSchema),
  /** Added in 3.0.0. The criteria that could not be judged. They have no
   *  verdict and do not count in `overall_score`. */
  not_scored: z.array(NotScoredSchema).optional(),
  /** Mean of verdict scores. Convenience field; consumers may recompute. */
  overall_score: z.number().min(0).max(10).nullable(),
  /** Free-form summary (≤ 2 sentences) of the dominant issue. */
  summary: z.string().nullable(),
  dom: SeeDomSchema.nullable(),
  console: SeeConsoleSchema.nullable(),
  screenshot: SeeScreenshotSchema.nullable(),
  page_problem: PageProblemField,
  may_still_be_loading: MayStillBeLoadingField,
  persona_id: z.string().optional(),
  artifacts_dir: z.string().optional(),
  model: z.string(),
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  /** Result-cache annotation. Absent when caching is not applicable. */
  cache: ResultCacheMetaSchema.optional(),
  /** ADR-034 — multi-dimensional audit envelope. The `judge`
   *  primitive's whole purpose IS visual scoring, so it always emits
   *  `diagnostics.visual` as a normalized mirror of its own verdicts /
   *  findings / overall_score / summary. Other diagnostics dimensions
   *  (popups / network / cookies / storage / performance) are absent
   *  by default — judge does not capture a live page in the way see /
   *  act / extract do (it operates on a screenshot only). */
  diagnostics: DiagnosticsSchema.optional(),
});

// ─────────────────────────────────────────────────────────────
// JudgementRequest: a review that waits for the calling AI's answer
//
// Without an API key, or with `judge_by: "caller"`, `judge`, `compare`,
// `diagnose` and `extract` return this instead of their result: the page,
// what to judge it by and the format of the answer. The AI that called the
// tool looks at the images and calls the tool again with `judgement_id` and
// `answer`, and gets the tool's usual result, with `model: "caller"`.
// ─────────────────────────────────────────────────────────────

/** One image to look at: a JPEG on disk that shows rows `y` to `y + height`
 *  of the page's screenshot. `part` numbers the images of the request;
 *  `page` says which page it shows when there are two. */
export const JudgementImageSchema = z.object({
  part: z.number().int().positive(),
  of: z.number().int().positive(),
  page: z.enum(["first", "second"]).optional(),
  path: z.string(),
  y: z.number().int().nonnegative(),
  height: z.number().int().positive(),
});

/** Added in 3.0.0. */
export const JudgementRequestSchema = z.object({
  schema_version: SchemaVersionField,
  schema: z.literal("JudgementRequest"),
  status: z.literal("awaiting_judgement"),
  /** Names this judgement in the second call. */
  judgement_id: z.string().regex(/^[0-9a-f]{16}$/),
  /** The tool to send the answer to. */
  kind: z.enum(["judge", "compare", "diagnose", "extract"]),
  how_to_answer: z.string(),
  /** Empty for `extract`. */
  criteria: z.array(
    z.object({
      id: z.string().min(1),
      label: z.string().min(1),
      description: z.string().min(1),
      /** Whether the answer may say `cannot_tell` instead of giving a score. */
      may_answer_cannot_tell: z.boolean(),
    }),
  ),
  images: z.array(JudgementImageSchema),
  /** JSON Schema of `answer`. */
  answer_format: z.record(z.string(), z.unknown()),
  /** The judgement can be answered until then. */
  expires_at: z.string(),
  /** Absent for `compare`, which does not say which page is which. */
  url_final: z.string().optional(),
  title: z.string().optional(),
  /** What `extract` is asked to find. */
  instruction: z.string().optional(),
  /** The page's visible text, for `extract`: the start of it when it is
   *  long, and then `page_text_file` holds all of it. */
  page_text: z.string().optional(),
  page_text_file: z.string().optional(),
  /** What `diagnose` measured, as lines an answer can cite. */
  measurements: z.string().optional(),
  may_still_be_loading: MayStillBeLoadingField,
  page_problem: PageProblemField,
  artifacts_dir: z.string().optional(),
  cost_usd: z.number().nonnegative(),
});

// ─────────────────────────────────────────────────────────────
// `compare` primitive
//
// A/B comparison primitive. Default behaviour is the **double-blind +
// synthesis** mode (3 vision calls): judge each side independently with
// the same rubric, then 1 comparison call sees both screenshots side-by-side
// with the per-side verdicts as context and emits per-criterion winners.
// `mode: "fast"` collapses to a single side-by-side call (1 vision call,
// at the cost of anchoring bias — see ADR-014).
//
// The double-blind default follows commercial UX-review practice (Nielsen
// Norman, Baymard) where each candidate is evaluated independently before
// being compared, so absolute scores are not contaminated by the
// difference between the two pages.
// ─────────────────────────────────────────────────────────────

/** `single_pass` was added in 3.0.0: the AI that called the tool scored both
 *  pages at once, in an order picked at random. It is not blind. */
export const CompareModeSchema = z.enum(["double_blind", "fast", "single_pass"]);

export const CompareWinnerSchema = z.enum(["a", "b", "tie"]);

export const CompareCriterionVerdictSchema = z.object({
  criterion_id: z.string().min(1),
  /** Per-side score recorded for this criterion. May be null in fast mode if the model only emitted a winner. */
  score_a: z.number().min(0).max(10).nullable(),
  score_b: z.number().min(0).max(10).nullable(),
  winner: CompareWinnerSchema,
  /** One-sentence rationale grounded in observed evidence from both sides. */
  rationale: z.string(),
});

export const CompareSideSchema = z.object({
  url_input: z.string().optional(),
  url_final: z.string(),
  title: z.string(),
  /** Embedded judge result for this side. `null` when caller pre-supplied a capture and judge was skipped.
   *  An MCP reply leaves out what the side or the comparison says already. */
  judge: JudgeResultSchema.partial({ url_final: true, title: true, screenshot: true, rubrics: true, criteria: true, model: true }).nullable(),
  screenshot: SeeScreenshotSchema.nullable(),
  page_problem: PageProblemField,
  may_still_be_loading: MayStillBeLoadingField,
  artifacts_dir: z.string().optional(),
});

export const CompareResultSchema = z.object({
  schema_version: SchemaVersionField,
  /** Which strategy was used. */
  mode: CompareModeSchema,
  rubrics: z.array(JudgeRubricKindSchema),
  criteria: z.array(JudgeCriterionSpecSchema),
  started_at: z.string().optional(),
  finished_at: z.string().optional(),
  status: z.enum(["ok", "error"]),
  error: z.string().optional(),
  side_a: CompareSideSchema,
  side_b: CompareSideSchema,
  /** Added in 3.0.0. With `mode: "single_pass"`, the side that was shown
   *  first: "the first page" in a rationale is this side. */
  first_side: z.enum(["a", "b"]).optional(),
  per_criterion: z.array(CompareCriterionVerdictSchema),
  /** Added in 3.0.0. The criteria that could not be judged. They have no
   *  entry in `per_criterion`. */
  not_scored: z.array(NotScoredSchema).optional(),
  /** The side that won more criteria. When both won as many, the overall
   *  winner the judge named, or else a tie. */
  overall_winner: CompareWinnerSchema,
  /** Free-form summary (≤ 3 sentences) of the dominant difference. */
  summary: z.string().nullable(),
  artifacts_dir: z.string().optional(),
  model: z.string(),
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  /**
   * Result-cache annotation. Reflects the synthesis call only;
   * each side's `judge` already carries its own `cache` field.
   */
  cache: ResultCacheMetaSchema.optional(),
  /** Multi-dimensional audit diagnostics (ADR-034).
   *  For compare, diagnostics describe the aggregate run; per-side
   *  diagnostics live on each side's underlying judge / see result. */
  diagnostics: DiagnosticsSchema.optional(),
});

// ─────────────────────────────────────────────────────────────
// `diagnose` primitive (ADR-034)
//
// Holistic page-health diagnosis. Where `judge` answers "score this page
// against a rubric" and `compare` answers "which of A vs B is better",
// `diagnose` answers "what is wrong with this page, why, and how should
// it be fixed". The primitive captures the page (`see` with eager
// `visualScoring`), reads every diagnostics dimension (whitebox,
// performance, visual), serialises them into a
// vision-call prompt, and returns a structured commercial-grade report.
//
// Commercial-grade fields (informed by Lighthouse, Sentry, Datadog
// Synthetics, Snyk, axe-core enterprise reporting):
//   - `confidence: 0..1` per finding (enterprise triage signal)
//   - `standards_mapping[]` per finding (WCAG, Core Web Vitals, OWASP,
//     GDPR... — feeds compliance reports without re-scoring)
//   - `evidence_refs[]` per finding cite specific diagnostics fields
//     (`diagnostics.performance.lcp_ms`) — anti-hallucination tether
//   - `overall_health_score: 0..100` (single-number dashboard signal)
//   - `dimension_scores[]` (drill-down for each diagnostic dimension)
//   - `executive_summary` (≤ 3 sentences, PM/CTO-readable layer)
//   - `findings_by_dimension` (index for grouped rendering)
// ─────────────────────────────────────────────────────────────

/** Severity bands match `JudgeFinding` so consumers with existing
 *  judge-shaped reporters can render diagnose findings without remap. */
export const DiagnoseSeveritySchema = z.enum(["critical", "high", "medium", "low"]);

/** Which diagnostics dimension a finding stems from. `cross_cutting`
 *  is reserved for issues that span multiple dimensions (e.g. "third-
 *  party tracker is both a performance tax AND a privacy concern"). */
export const DiagnoseDimensionSchema = z.enum([
  "performance",
  "visual",
  "whitebox",
  "security",
  "accessibility",
  "seo",
  "privacy",
  "cross_cutting",
]);

/** Single industry-standard reference a finding maps to. The `framework`
 *  field is open-string (not enum) so callers can register new
 *  frameworks (NIST, PCI DSS, HIPAA, ...) without a schema bump.
 *  `id` is the citation within that framework. `url` is optional but
 *  strongly encouraged so report consumers can deep-link. */
export const StandardsReferenceSchema = z.object({
  /** Standards body / framework name (e.g. "WCAG 2.2", "Core Web Vitals", "OWASP Top 10 2021", "GDPR"). */
  framework: z.string().min(1),
  /** Citation within that framework (e.g. "SC 1.4.3", "LCP", "A01:2021", "Art. 32"). */
  id: z.string().min(1),
  /** Optional deep-link to the spec. */
  url: z.string().optional(),
  /** Short human-readable label (e.g. "Contrast (Minimum)"). */
  label: z.string().optional(),
});

/** Anti-hallucination: every finding must cite at least one specific
 *  diagnostics field it was derived from. The path follows JSON-pointer
 *  conventions ("/diagnostics/performance/lcp_ms"). The `value` is
 *  serialised as a string for stable transport (numbers / booleans /
 *  arrays all stringified). */
export const EvidenceRefSchema = z.object({
  /** JSON-pointer-style path into the diagnose result (or upstream see
   *  result's diagnostics envelope). */
  path: z.string().min(1),
  /** Stringified value of that field at evaluation time. */
  value: z.string(),
  /** One-sentence explanation of why this field supports the finding. */
  note: z.string().optional(),
});

export const DiagnoseFindingSchema = z.object({
  /** Stable id (snake_case) — useful for diffing across runs / triage. */
  id: z.string().min(1),
  severity: DiagnoseSeveritySchema,
  dimension: DiagnoseDimensionSchema,
  /** One-sentence problem statement. */
  title: z.string().min(1),
  /** Two-to-five sentence problem description. */
  description: z.string().min(1),
  /** Inferred root cause (one to three sentences). */
  root_cause: z.string(),
  /** Concrete actionable fix (one to three sentences). */
  recommendation: z.string(),
  /** 0..1 confidence the finding is real (not a false positive). */
  confidence: z.number().min(0).max(1),
  /** Cited diagnostics fields. MUST be non-empty for severity != 'low'. */
  evidence_refs: z.array(EvidenceRefSchema).default([]),
  /** Standards mapping for compliance reports. Optional but encouraged. */
  standards_mapping: z.array(StandardsReferenceSchema).default([]),
  /** Physical location on screen (e.g. "hero CTA", "footer column 2"). */
  affected_location: z.string().optional(),
  /** Optional URL the finding is bound to (e.g. failing network request). */
  affected_url: z.string().optional(),
  /** Optional CSS / DOM selector. */
  affected_selector: z.string().optional(),
});

/** Per-dimension drill-down score. `score` is a 0..100 composite where
 *  100 = "no issues found in this dimension". */
export const DiagnoseDimensionScoreSchema = z.object({
  dimension: DiagnoseDimensionSchema,
  /** 0..100 composite. Higher is healthier. */
  score: z.number().min(0).max(100),
  /** Number of findings in this dimension by severity. */
  finding_counts: z.object({
    critical: z.number().int().nonnegative().default(0),
    high: z.number().int().nonnegative().default(0),
    medium: z.number().int().nonnegative().default(0),
    low: z.number().int().nonnegative().default(0),
  }),
  /** One-sentence summary of the dimension's state. */
  summary: z.string(),
});

export const DiagnoseResultSchema = z.object({
  schema_version: SchemaVersionField,
  url_input: z.string().optional(),
  url_final: z.string(),
  title: z.string(),
  loaded_at: z.string().optional(),
  status: z.enum(["ok", "error"]),
  error: z.string().optional(),
  /** PM/CTO-readable summary (≤ 3 sentences). */
  executive_summary: z.string(),
  /** 0..100 single-number health score across all dimensions.
   *  Computed as a severity-weighted aggregation of dimension_scores.
   *  `null` when no score could be computed (e.g. the diagnosis call
   *  failed): treat it as unknown, never as a clean bill of health.
   *  Nullable since 2.0.0. */
  overall_health_score: z.number().min(0).max(100).nullable(),
  /** Per-dimension drill-down. One entry per dimension actually
   *  evaluated (absent dimensions had no diagnostics data). */
  dimension_scores: z.array(DiagnoseDimensionScoreSchema),
  /** Full findings list. Order: severity desc, then confidence desc. */
  findings: z.array(DiagnoseFindingSchema),
  /** Convenience index: dimension → array of finding ids. Saves
   *  consumers from scanning findings[] when grouping for a UI. */
  findings_by_dimension: z.partialRecord(DiagnoseDimensionSchema, z.array(z.string())).optional(),
  /** Added in 3.0.0. The findings that were left out, and why: they cited
   *  nothing that was measured, or named a dimension that was not checked. */
  dropped_findings: z.array(z.object({ title: z.string(), reason: z.string() })).optional(),
  /** Upstream `see`-style metadata so consumers don't need to read the
   *  raw see envelope to get screenshot / dom / console info. */
  screenshot: SeeScreenshotSchema.nullable(),
  may_still_be_loading: MayStillBeLoadingField,
  page_problem: PageProblemField,
  /** Persona id used for the upstream capture. */
  persona_id: z.string().optional(),
  artifacts_dir: z.string().optional(),
  /** Vision model id used for the diagnosis call. */
  model: z.string(),
  cost_usd: z.number().nonnegative(),
  duration_ms: z.number().nonnegative(),
  cache: ResultCacheMetaSchema.optional(),
  /** ADR-034 envelope. The diagnose primitive ALWAYS attaches the
   *  upstream see's full diagnostics object so report consumers can
   *  cross-reference findings to raw signal. */
  diagnostics: DiagnosticsSchema.optional(),
});

export const PersonaSummarySchema = z.object({
  id: z.string(),
  display_name: z.string(),
  country: z.string(),
  language: z.string(),
  device: z.enum(["desktop", "tablet", "mobile"]),
  payment_tier: z.enum(["free", "pro", "max", "power"]),
  /** BCP 47 locale the browser context runs with (e.g. "pt-BR"). */
  locale: z.string().optional(),
  /** Viewport the persona's browser opens at, when the persona pins one. */
  viewport: z
    .object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .optional(),
});

export const ListPersonasResultSchema = z.array(PersonaSummarySchema);
export const ListScenariosResultSchema = z.array(z.string());

// ─────────────────────────────────────────────────────────────
// `session`: the browsers `see` and `act` keep open
// ─────────────────────────────────────────────────────────────

export const SessionResultSchema = z.object({
  schema_version: SchemaVersionField,
  /** Names of the sessions this call closed. Only after a `close`. */
  closed: z.array(z.string()).optional(),
  /** The saved profile this call deleted. Only after a `forget`. */
  forgotten: z.string().optional(),
  /** The evidence this call wrote. Only after an `export`. */
  exported: z
    .object({
      session: z.string(),
      /** Holds `evidence.md`, `evidence.json`, `document-template.md` and `screenshots/`. */
      folder: z.string(),
      /** The calls to `see` and `act` it is about. */
      steps: z.number().int().positive(),
      /** How many pages of each level there are. PixelCheck works the level out from its own record. */
      pages: z.object({
        /** Seen, and something was done there whose result a `wait_for` step showed. */
        checked: z.number().int().nonnegative(),
        /** There are a screenshot and a summary. */
        seen: z.number().int().nonnegative(),
        /** Opened, and its content was not seen. */
        tried: z.number().int().nonnegative(),
        /** Only a link to it was seen. */
        found: z.number().int().nonnegative(),
      }),
      screenshots: z.number().int().nonnegative(),
      network_calls: z.number().int().nonnegative(),
    })
    .optional(),
  /** Sessions this call did not close, and why. `error_code` is set when one is still open. */
  not_closed: z.array(z.object({ name: z.string(), error: z.string(), error_code: z.string().optional() })).optional(),
  /** The open sessions of this server, oldest first; after a `close`, those that are left. */
  sessions: z.array(
    z.object({
      name: z.string(),
      /** Where its current tab is, credentials redacted. Null when no page has been opened in it, and while a person has the browser. */
      url: z.string().nullable(),
      tabs: z.number().int().nonnegative(),
      headless: z.boolean(),
      browser: BrowserField,
      /** Where its cookies and localStorage are saved. Absent when they go with the session. */
      profile: z.string().optional(),
      /** Seconds until what has changed in them is saved. Absent when it is. */
      saved_in_seconds: z.number().int().positive().optional(),
      /** The only sites its pages may go to. Absent when they may go anywhere. */
      sites: z.array(z.string()).optional(),
      /** The tool whose call is using it now, or `a person` after a `handoff`. */
      busy_with: z.string().optional(),
      /** Seconds since its last call ended. Absent while it is in use. */
      unused_seconds: z.number().int().nonnegative().optional(),
    }),
  ),
  /** The names of the saved profiles on this machine, open or not. */
  saved_profiles: z.array(z.string()),
});
export type SessionResult = z.infer<typeof SessionResultSchema>;

// ─────────────────────────────────────────────────────────────
// `handoff` and `wait_for_human`: a session's browser in a person's hands
// ─────────────────────────────────────────────────────────────

export const HandoffResultSchema = z.object({
  schema_version: SchemaVersionField,
  session: z.string(),
  /**
   * `with_person`: they have the browser, and no other call can use it.
   * Otherwise it is the caller's again: the person said they were done, the
   * page that stood in the way is gone, or nobody finished in time.
   */
  status: z.enum(["with_person", "done", "block_page_gone", "timed_out"]),
  /** Until the handoff ends by itself. Only while `with_person`. */
  seconds_left: z.number().int().nonnegative().optional(),
  /** What to tell the user, and what to do next. */
  message: z.string(),
});
export type HandoffResult = z.infer<typeof HandoffResultSchema>;

// ─────────────────────────────────────────────────────────────
// Long calls that reply before they are done (`job_status`, `job_cancel`)
// ─────────────────────────────────────────────────────────────

export const JobResultSchema = z.object({
  schema_version: SchemaVersionField,
  /**
   * `queued` and `running`: ask again later. The other four are final and
   * never change. `completed` and `failed`: the call has ended, and its own
   * reply is in the blocks after this one. `cancelled` and `interrupted`:
   * there is no such reply; `partial` has what there was by then.
   */
  status: z.enum(["queued", "running", "completed", "failed", "cancelled", "interrupted"]),
  job_id: z.string(),
  /** The tool whose call it is. */
  tool: z.string(),
  /** Parts done: tests, actions of an audit, loads and reviews of a page. */
  done: z.number().int().nonnegative(),
  /** How many there are, or at most can be. Null when that is not known. */
  total: z.number().int().nonnegative().nullable(),
  doing: z.string().optional(),
  started_at: z.string(),
  /** When the job last reported anything. */
  updated_at: z.string(),
  /** The model calls that have ended. */
  cost_usd: z.number().nonnegative(),
  /** What there is so far. Its fields depend on the tool. */
  partial: z.record(z.string(), z.unknown()).optional(),
  /** What the status means, and what to do next. */
  message: z.string(),
});
export type JobResult = z.infer<typeof JobResultSchema>;

// ─────────────────────────────────────────────────────────────
// `list_capabilities` self-describe tool (ADR-016)
// ─────────────────────────────────────────────────────────────

/**
 * Static cost estimate for one invocation of a tool. The numbers are
 * rough USD ranges meant to support AI plan-stage decisions ("can I
 * afford 50 of these?") — they are NOT measured per-call. Real spend
 * is reported per-result via `cost_usd` on each tool's envelope.
 *
 * `unit` describes the scope:
 *   - `per_call` — one invocation of the tool
 *   - `per_step` — one entry in a sequence (e.g. one `act`/`note` step)
 *   - `per_persona_scenario` — one persona × one scenario (audit_url)
 *
 * `notes` is optional one-line context (e.g. "vision call only when
 * `goal` is set" for `see`).
 */
export const CostEstimateSchema = z.object({
  typical: z.number().nonnegative(),
  min: z.number().nonnegative(),
  max: z.number().nonnegative(),
  unit: z.enum(["per_call", "per_step", "per_persona_scenario"]),
  notes: z.string().optional(),
});

/**
 * Side effects a tool may produce. The list is exhaustive: tools must
 * surface every effect they can cause so an AI agent can reason about
 * idempotency / undo strategies / sandboxing without inspecting source.
 *
 *   - `navigation`         — drives a browser to a URL
 *   - `state_changing`     — mutates remote state (form submit, click
 *                            "delete", login, etc.)
 *   - `fs_writes_artifacts`— writes screenshots / DOM / per-call sidecar
 *                            JSON to a primitive artifacts dir
 *   - `fs_writes_history`  — appends to the local history DB / reports
 *                            tree
 *   - `fs_reads`           — reads project files (personas, scenarios,
 *                            history, fixtures) — pure read, no writes
 *   - `network_egress`     — calls an LLM provider (Anthropic) or other
 *                            third party. Implied by every tool that
 *                            uses vision / Stagehand, but called out
 *                            explicitly so callers can isolate
 *                            offline-only tools.
 *
 * Only effects the tool itself produces are listed. Cross-tool effects
 * (e.g. `compare` calls `judge` which writes artifacts) are NOT
 * propagated up — the tool's own row covers what its handler does.
 */
export const ToolSideEffectSchema = z.enum([
  "navigation",
  "state_changing",
  "fs_writes_artifacts",
  "fs_writes_history",
  "fs_reads",
  "network_egress",
]);

/**
 * Static dependency declarations — what a caller must have configured
 * before this tool can succeed. INTENTIONALLY does not probe runtime
 * state (whether each env var is currently set) because that would
 * leak secret-presence to every caller. Agents who hit a missing
 * dependency get a normal error from the tool body.
 */
export const ToolRequirementsSchema = z.object({
  /** Env var names of the keys this tool does not work without (e.g. "ANTHROPIC_API_KEY"). */
  api_keys: z.array(z.string()),
  /** Added in 3.0.0. Keys it uses when they are set and works without: the
   *  AI that called it then does the part a model would have done. */
  optional_api_keys: z.array(z.string()).optional(),
  /** Whether the handler launches a Chromium instance. */
  browser: z.boolean(),
  /** Whether the project is expected to ship a personas/ directory. */
  personas_dir: z.boolean().optional(),
  /** Whether the project is expected to ship a scenarios/ directory. */
  scenarios_dir: z.boolean().optional(),
});

/**
 * Per-tool capability descriptor. Same `name` / `description` /
 * `input_schema` the MCP `tools/list` returns, plus the richer fields
 * that are deliberately kept off the spec-level catalog (see
 * server.ts comment).
 *
 * Since 2.0.0 only `name`, `kind` and `requires` are required. The other
 * descriptive fields may be left out, so a compact listing can skip what
 * `tools/list` already carries; whether a tool needs an API key is read
 * from `requires.api_keys`.
 */
export const ToolCapabilitySchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  kind: z.enum(["preset", "primitive", "meta"]),
  /** Raw JSON Schema the MCP catalog publishes for `arguments`. */
  input_schema: z.record(z.string(), z.unknown()).optional(),
  /** Title of the published JSON Schema in `docs/schemas/`. */
  result_schema: z.string().optional(),
  /** Whether the result cache will key on this tool's inputs. */
  cacheable: z.boolean().optional(),
  /** Static cost band for one invocation. */
  cost_estimate_usd: CostEstimateSchema.optional(),
  /** Effects the handler itself may produce. */
  side_effects: z.array(ToolSideEffectSchema).optional(),
  /** Static dependency declarations (no runtime state probed). */
  requires: ToolRequirementsSchema,
});

/**
 * One env var entry in the capabilities envelope. `default` is shown
 * as a string to keep the contract stable across number / path /
 * boolean defaults; without it there is no built-in default. Before
 * 3.0.0 an empty string said that.
 *
 * `scope` indicates which subsystem reads the variable so callers can
 * filter (e.g. "show me only the cache knobs").
 *
 * Secret names appear here (`ANTHROPIC_API_KEY`) but their values
 * never do; `required: true` simply marks the variable as a
 * dependency, not a presence probe. A row without it is optional.
 */
export const EnvVarDocSchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  scope: z.enum([
    "auth",
    "cache",
    "cost_guard",
    "artifacts",
    "logging",
    "memory",
    "reports",
    /** Which addresses the browser may reach (private ranges, loopback, allow-lists). */
    "network",
    /** Browser installation and launch. */
    "browser",
  ]),
  default: z.string().optional(),
  required: z.boolean().optional(),
});

/** Live state of the result cache. Path is exposed (paths are not secrets); secrets never are. */
export const CacheInfoSchema = z.object({
  enabled: z.boolean(),
  ttl_ms_default: z.number().nonnegative(),
  path: z.string(),
});

/** The MCP server identity stamped onto every capability response. */
export const ServerInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
});

export const ListCapabilitiesResultSchema = z.object({
  schema_version: SchemaVersionField,
  server: ServerInfoSchema,
  /** Same RESULT_SCHEMA_VERSION above; surfaced so callers can plan for migrations without parsing schema_version. */
  result_schema_version: z.string(),
  /** Added in 3.0.0. Settings in the server's environment that it cannot use as they are. */
  warnings: z.array(z.string()).optional(),
  /** Added in 3.0.0. The tool groups `PIXELCHECK_TOOLS` leaves out, each with the setting that turns it on. Absent when there are none. */
  groups_off: z.array(z.object({ group: z.string(), tools: z.array(z.string()), turn_on: z.string() })).optional(),
  /** Stable insertion-ordered list of every tool this server offers. */
  tools: z.array(ToolCapabilitySchema),
  /** Public env vars that influence behaviour. Secrets named, never valued. */
  env: z.array(EnvVarDocSchema),
  /** result cache state. */
  cache: CacheInfoSchema,
});

/** One failed test in a `run_tests` reply. */
export const TestFailureSchema = z.object({
  /** The test file, from the project folder. */
  file: z.string(),
  /** The line that failed, or the one the test starts on when the failure is in another file. */
  line: z.number().int().nonnegative(),
  title: z.string(),
  /** What Playwright said, cut short and fenced: it can quote the page. */
  error: z.string(),
  /** Files, from `artifacts_dir`; null when there is none. */
  trace: z.string().nullable(),
  screenshot: z.string().nullable(),
  /** The picture of what differs from the baseline image. */
  diff: z.string().nullable(),
});

/** Reply of `run_tests`. */
export const RunTestsResultSchema = z.object({
  schema_version: SchemaVersionField,
  /**
   * `passed_with_flaky`: some tests passed only when run again. `no_tests`:
   * none was found, or all are skipped. `timed_out`: the counts are of what
   * had finished. `error`: the tests could not be run.
   */
  status: z.enum(["passed", "passed_with_flaky", "failed", "no_tests", "timed_out", "error"]),
  /** The browser the call named. Absent for Chromium, and when it named none. */
  browser: BrowserField,
  /** Why there is no usable result, or why a run without a failed test failed. */
  error: z.string().nullable(),
  /** What Playwright said about the run as a whole, fenced. */
  detail: z.string().nullable(),
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  flaky: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  /** Tests that neither ran nor were skipped, because the run ended before them. */
  did_not_run: z.number().int().nonnegative(),
  /** Assertions written in the test files of this run. */
  assertions: z.number().int().nonnegative(),
  /** Baseline images that did not exist and were written by this run. */
  new_baselines: z.number().int().nonnegative(),
  duration_ms: z.number().nonnegative(),
  /** The folder of the files that `failures` names, from the project folder; null when no test failed. */
  artifacts_dir: z.string().nullable(),
  /** At most ten; `failed` is the number of all. */
  failures: z.array(TestFailureSchema),
  /** Fewer assertions than at the last run, new baseline images, failures left out. */
  notes: z.array(z.string()),
  /** The copy of Playwright that ran; null when none was started. */
  playwright: z.object({ version: z.string(), from: z.enum(["project", "pixelcheck"]) }).nullable(),
  /** The HTML report and Playwright's own results, from the project folder. */
  report: z.string().nullable(),
  results: z.string().nullable(),
});

export type RunTestsResult = z.infer<typeof RunTestsResultSchema>;

// HistoryEntry — used by get_last_report. Match history.ts shape.
export const HistoryEntrySchema = z.object({
  schema_version: SchemaVersionField,
  id: z.string(),
  tag: z.string().nullable(),
  projectName: z.string(),
  startedAt: z.string(),
  durationMs: z.number().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  totalUnits: z.number().int().nonnegative(),
  passCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  failCount: z.number().int().nonnegative(),
  totalIssues: z.number().int().nonnegative(),
  criticalIssues: z.number().int().nonnegative(),
  overallScore: z.number(),
  dimensionAverages: z.record(z.string(), z.number()),
  /** Result schema version this row was written under (camelCase for parity with HistoryEntry). */
  schemaVersion: z.string().optional(),
});

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

/**
 * Validate `value` against `schema` using safeParse. On failure, emit a
 * structured warning (logger.warn) and return the original value unchanged.
 *
 * v1.0.0 is observe-only by design — never block the producer. Once a
 * future calibration period confirms zero drift, callers may switch to
 * `schema.parse()` directly to enforce.
 */
export function validateResult<T>(
  resultName: string,
  schema: z.ZodType<T>,
  value: unknown,
): unknown {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    // Lazy logger lookup so tests can rebuild the cache between cases.
    getLogger("result-schema").warn(
      {
        result: resultName,
        schema_version: RESULT_SCHEMA_VERSION,
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          code: i.code,
          message: i.message,
        })),
      },
      `result schema mismatch (observe-only; not blocking)`,
    );
  }
  return value;
}

/**
 * Attach `schema_version` to a plain result object idempotently.
 *
 * - If the input is non-object, returns it unchanged.
 * - If `schema_version` is already set, returns the input unchanged (no
 *   downgrade — preserves whatever the producer stamped).
 * - Otherwise, returns a SHALLOW copy with `schema_version` prepended so
 *   the field appears first in JSON.stringify output.
 */
export function attachSchemaVersion<T>(value: T): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }
  const obj = value as Record<string, unknown>;
  if (typeof obj.schema_version === "string" && obj.schema_version.length > 0) {
    return value;
  }
  // Place schema_version first so it sits at the top of the serialized JSON.
  const stamped = { schema_version: RESULT_SCHEMA_VERSION, ...obj };
  return stamped as unknown as T;
}

// ─────────────────────────────────────────────────────────────
// Inferred types (for downstream library consumers)
// ─────────────────────────────────────────────────────────────

/** Fields a result of the library always has. They are optional in the
 *  schemas because an MCP reply can leave them out (src/mcp/reply-shape.ts). */
interface ReturnedPage {
  url_input: string;
  loaded_at: string;
  screenshot: (z.infer<typeof SeeScreenshotSchema> & { sha256: string }) | null;
  persona_id: string;
  artifacts_dir: string;
}

export type AuditRunSchemaShape = z.infer<typeof AuditRunSchema>;
export type ScenarioRunResultSchemaShape = z.infer<typeof ScenarioRunResultSchema>;
export type StepResultSchemaShape = z.infer<typeof StepResultSchema>;
export type CriticResultSchemaShape = z.infer<typeof CriticResultSchema>;
export type GateResultSchemaShape = z.infer<typeof GateResultSchema>;
export type CalibrationReportSchemaShape = z.infer<typeof CalibrationReportSchema>;
export type BenchmarkReportSchemaShape = z.infer<typeof BenchmarkReportSchema>;
export type BenchmarkTaskResultSchemaShape = z.infer<typeof BenchmarkTaskResultSchema>;
export type MutationResultSchemaShape = z.infer<typeof MutationResultSchema>;
export type AuditUrlResultShape = z.infer<typeof AuditUrlResultSchema>;
export type ExploreUrlResultShape = z.infer<typeof ExploreUrlResultSchema>;
export type AuditBrief = z.infer<typeof AuditBriefSchema>;
export type DimensionNotScored = z.infer<typeof DimensionNotScoredSchema>;
export type CalibrateCriticResultShape = z.infer<typeof CalibrateCriticResultSchema>;
export type SeeResultShape = z.infer<typeof SeeResultSchema>;
export type ActStepShape = z.infer<typeof ActStepSchema>;
export type ActStepResultShape = z.infer<typeof ActStepResultSchema>;
export type ActResultShape = z.infer<typeof ActResultSchema>;
export type ExtractResultShape = z.infer<typeof ExtractResultSchema>;
export type JudgeRubricKind = z.infer<typeof JudgeRubricKindSchema>;
export type JudgeCriterionSpec = z.infer<typeof JudgeCriterionSpecSchema>;
export type JudgeVerdict = z.infer<typeof JudgeVerdictSchema>;
export type JudgeFinding = z.infer<typeof JudgeFindingSchema>;
export type JudgeResultShape = z.infer<typeof JudgeResultSchema> & ReturnedPage & { dom: (z.infer<typeof SeeDomSchema> & { headings: string[] }) | null };
export type NotScored = z.infer<typeof NotScoredSchema>;
export type JudgementRequest = z.infer<typeof JudgementRequestSchema> & Pick<ReturnedPage, "artifacts_dir">;
export type CompareMode = z.infer<typeof CompareModeSchema>;
export type CompareWinner = z.infer<typeof CompareWinnerSchema>;
export type CompareCriterionVerdict = z.infer<typeof CompareCriterionVerdictSchema>;
export type CompareSide = Omit<z.infer<typeof CompareSideSchema>, "judge"> &
  Pick<ReturnedPage, "url_input" | "artifacts_dir" | "screenshot"> & { judge: JudgeResultShape | null };
export type CompareResultShape = Omit<z.infer<typeof CompareResultSchema>, "side_a" | "side_b"> &
  Pick<ReturnedPage, "artifacts_dir"> & { started_at: string; finished_at: string; side_a: CompareSide; side_b: CompareSide };
export type ResultCacheMeta = z.infer<typeof ResultCacheMetaSchema>;
export type VisualVerdict = z.infer<typeof VisualVerdictSchema>;
export type VisualFinding = z.infer<typeof VisualFindingSchema>;
export type VisualScoring = z.infer<typeof VisualScoringSchema>;
export type DiagnoseSeverity = z.infer<typeof DiagnoseSeveritySchema>;
export type DiagnoseDimension = z.infer<typeof DiagnoseDimensionSchema>;
export type StandardsReference = z.infer<typeof StandardsReferenceSchema>;
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;
export type DiagnoseFinding = z.infer<typeof DiagnoseFindingSchema>;
export type DiagnoseDimensionScore = z.infer<typeof DiagnoseDimensionScoreSchema>;
export type DiagnoseResultShape = z.infer<typeof DiagnoseResultSchema> &
  ReturnedPage &
  Required<Pick<z.infer<typeof DiagnoseResultSchema>, "findings_by_dimension">>;
