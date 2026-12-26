/**
 * `extract` primitive (N-4) — schema-bound structured extraction.
 *
 * Intent: an AI agent (Claude Code etc.) wants a typed payload back from a
 * URL — pricing tiers, feature lists, FAQ entries, plan comparisons —
 * shaped exactly the way it asked for. Caller hands us a JSON Schema
 * (industry-standard, JSON-serialisable across the MCP wire), the
 * primitive converts it to a Zod schema, runs Stagehand's `extract()`,
 * and returns matching `data` plus the standard see/act envelope (DOM
 * summary, console errors, screenshot, persona, artifacts, cost,
 * duration).
 *
 * Without a model, `requestExtract` opens the page with Playwright and
 * returns its text for the AI that called to read, and `answerExtract`
 * checks what it found against the same schema.
 *
 * Engine with a model: single — Stagehand only. Unlike `see` (raw Playwright fast
 * path) and `act` (auto-picked between Playwright and Stagehand based on
 * step kinds), `extract` is fundamentally LLM-driven: there is no
 * deterministic alternative for "give me an arbitrarily-shaped object
 * matching this schema." If Stagehand isn't installed, the primitive
 * surfaces a clear error message at open-time.
 *
 * JSON Schema subset (whitelist):
 *   - type: object | array | string | number | integer | boolean | null
 *   - type: ["string", "null"] (nullable shorthand)
 *   - properties / required (object members + which are mandatory)
 *   - items (array element schema)
 *   - enum (string | number | boolean enums; string-only → z.enum)
 *   - description (forwarded to .describe() for LLM hint quality)
 *   - nullable: true (OpenAPI shorthand for "or null")
 *   - additionalProperties (accepted but ignored — strip is our default)
 *   - pattern / minLength / maxLength / minimum / maximum (accepted but
 *     ignored at conversion time; Stagehand's LLM prompt does not
 *     enforce them anyway)
 *   - title / default / examples / $schema / $id (metadata, no-op)
 *
 * Explicitly rejected (clear error to the caller):
 *   - oneOf / anyOf / allOf / not / $ref
 *   - patternProperties / dependencies / if / then / else
 *   - const (use a single-element enum instead)
 *
 * The root schema must be `type: "object"` because Stagehand's
 * `page.extract()` requires `T extends z.ZodObject`.
 *
 * Cost-guard: Stagehand v2 exposes a running `metrics` object on the
 * Stagehand instance (extractPromptTokens / extractCompletionTokens).
 * The primitive snapshots `metrics` before and after the extract call,
 * and charges the difference through `chargeCompleted`, so the persistent
 * daily ledger stays accurate. A call that crosses a cap has been paid for:
 * its data is returned as usual, and the next call is refused.
 *
 * Test seams: `_openStagehand` replaces the Stagehand init+open path,
 * and `_callExtract` replaces the extract method on the opened session
 * so unit tests can stub the LLM round-trip without spinning Stagehand.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type BrowserContext, type Page } from "playwright";
import { z } from "zod";

import { requireAgentComponent } from "../agent-component.js";
import { getLogger } from "../logger.js";
import { findPageProblem, type PageProblem } from "../block-page.js";
import { describeError } from "../error-text.js";
import { isGuardStop, throwIfGuardRefused } from "../net-guard/navigation.js";
import { readDomSummary, readPageText } from "../../agent/dom-summary.js";
import {
  captureLayout,
  changedSinceCaptureStart,
  saveCapture,
  startCaptureWatch,
  type PageLayout,
} from "../page-capture.js";
import { scrollForLazyContent } from "../lazy-scroll.js";
import { readTitle, withinReadLimit } from "../page-read-limit.js";
import { DEFAULT_WAIT_CACHE_KEY } from "../page-settle.js";
import { CLOSE_LIMIT_MS, closeNow, markerOf, waitAtMost } from "../browser/close-on-cancel.js";
import { openPageOnBrowser, type OpenedPage } from "../browser/open-page.js";
import { chargeCompleted } from "../charged-call.js";
import { withStagehandBudget } from "../stagehand-spend.js";
import { RESULT_SCHEMA_VERSION, type JudgementRequest, type ResultCacheMeta } from "../result-schema.js";
import { checkedAnswer } from "../judgement/answer.js";
import {
  requestJudgement,
  sendAnswer,
  writeImageParts,
  type BaseMaterial,
} from "../judgement/request.js";
import { cacheEnabledFor, withResultCache } from "../result-cache.js";
import type { ConsoleError } from "../types.js";
import {
  DEFAULT_LOCALE,
  DEFAULT_TIMEZONE,
  DEFAULT_VIEWPORT,
  see,
  type SeePersonaHints,
  type WaitFor,
} from "./see.js";
import { VisualCollector, shouldScore } from "../visual-collector.js";
import { consoleErrorCount } from "../console-errors.js";
import { screenshotMasked } from "../masked-screenshot.js";

const log = getLogger("primitive.extract");

// ─────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────

/**
 * Minimal JSON Schema subset accepted by the converter. Documented above.
 * Intentionally `unknown`-shaped at runtime — we walk the keys ourselves
 * and reject unsupported ones with a precise error message.
 */
export type JsonSchemaSubset = Record<string, unknown>;

export interface ExtractOptions {
  /** Target URL. Required. */
  url: string;
  /**
   * JSON Schema describing the desired payload shape. Optional — when
   * omitted, Stagehand falls back to `{ extraction: string }` and
   * returns free-form prose answering the `instruction`.
   */
  schema?: JsonSchemaSubset;
  /**
   * Natural-language hint passed to Stagehand's extract LLM call. When
   * absent, the primitive synthesises one from the schema's top-level
   * field names (and optional `description` annotations) so extraction
   * quality stays high without forcing the caller to write boilerplate.
   */
  instruction?: string;
  /**
   * Constrain extraction to a CSS sub-region. Forwarded to Stagehand
   * as `selector`. Useful for pages with multiple repeated sections
   * (e.g. pricing-card grid: `selector: "main"`).
   */
  selector?: string;
  /** Optional persona-shaped navigation hints. */
  persona?: SeePersonaHints;
  /** Override viewport (overrides persona viewport). */
  viewport?: { width: number; height: number };
  /** Final-screenshot full-page vs viewport-only. Default true. */
  fullPage?: boolean;
  /** Include final DOM summary. Default true. */
  includeDom?: boolean;
  /** Include captured console errors. Default true. */
  includeConsole?: boolean;
  /** Per-navigation timeout (ms). Default 30000. */
  timeoutMs?: number;
  /**
   * Initial-navigation wait strategy. Default: the `load` event, then up to
   * 3 s for the page to settle; the result sets `may_still_be_loading` when
   * it had not. An explicit value is used as is.
   */
  waitFor?: WaitFor;
  /** Run headless. Default true. */
  headless?: boolean;
  /** Where to write per-call artifacts. Default `$AUDIT_EXTRACTS_DIR` or `~/.pixelcheck/extracts/`. */
  artifactsRoot?: string;
  /** LLM model id (must be a key in PRICING). Default `"claude-sonnet-4-6"`. */
  model?: string;

  /**
   * Rubric-based visual scoring (PR-D / ADR-034). See `SeeOptions.visualScoring`
   * for the full mode semantics. `'auto'` mode invokes whenever the host
   * primitive runs (since extract always makes an LLM call for the data
   * extraction itself, bundling visual scoring is the same cost shape).
   * Default `'off'`.
   */
  visualScoring?: import("../visual-collector.js").VisualScoringMode;
  /** Built-in rubrics for visual scoring. Default `["aesthetic"]`. */
  visualRubrics?: import("./judge.js").JudgeOptions["rubrics"];
  /** Caller-supplied criteria appended after rubric criteria. */
  visualCustomCriteria?: import("./judge.js").JudgeOptions["customCriteria"];
  /** Vision model used for visual scoring. Default `DEFAULT_JUDGE_MODEL`. */
  visualModel?: string;
  /**
   * Test seam: replace the vision call used by visual scoring (PR-D).
   * Production callers never set this.
   */
  _callVision?: typeof import("../llm.js").callVision;

  /**
   * Result cache. Caching is on by default, except that
   * localhost and private network addresses are not cached
   * unless this is `true`. The cache key
   * covers url, schema, instruction, selector, persona/viewport, and
   * model — anything that would change the extracted data.
   */
  cache?: boolean;
  cacheBust?: boolean;
  cacheTtlMs?: number;

  // ── Test seams ────────────────────────────────────────────────
  /** Replace the Stagehand init+open path. */
  _openStagehand?: StagehandOpenFn;
  /**
   * Replace the extract method on the opened session. Lets unit tests
   * stub the LLM round-trip without ever spinning Stagehand. The shape
   * mirrors what we'd otherwise call as `page.extract(args)`.
   */
  _callExtract?: ExtractCallFn;
  /** Replace the capture of `requestExtract`. */
  _see?: typeof see;
}

export interface ExtractResult {
  schema_version: string;
  url_input: string;
  url_final: string;
  title: string;
  loaded_at: string;
  status: "ok" | "error";
  error?: string;
  /** `caller`: the AI that called the tool found the data. */
  engine: "stagehand" | "caller";
  data: unknown;
  schema_used?: JsonSchemaSubset;
  instruction_used?: string;
  selector_used?: string;
  dom: {
    /** Visible, usable controls on the page. */
    interactive_count: number;
    /** Visible `h1`–`h6` headings in page order, at most 20, each `"<tag>: <text>"`: the summary's `[Headings]` list. */
    headings: string[];
    /** Headings and controls (links as absolute addresses, credentials redacted). */
    summary: string;
    /** Visible text, one block per line; ends with a "(truncated: …)" line when cut. */
    text_excerpt?: string;
  } | null;
  console: { errors_count: number; errors: ConsoleError[] } | null;
  screenshot: {
    path: string;
    sha256: string;
    bytes?: number;
    width?: number;
    height?: number;
  } | null;
  /** Page width against the viewport; absent when the page could not be measured. */
  layout?: PageLayout;
  /** True when the default wait ended with the page still changing or
   *  showing a loading indicator, or, with that wait, when the page changed
   *  between its screenshot and the reads that follow it. Absent otherwise. */
  may_still_be_loading?: boolean;
  /** A CAPTCHA, a check of the browser or a refusal in place of the page asked for, or a blank page and why. Absent for an ordinary page. */
  page_problem?: PageProblem;
  persona_id: string;
  artifacts_dir: string;
  cost_usd: number;
  duration_ms: number;
  /** Result-cache annotation. Absent when caching not applicable. */
  cache?: ResultCacheMeta;
  /** Multi-dimensional audit diagnostics (ADR-034 / Phase 0). Populated
   *  by WhiteboxCollector when default open path is used. */
  diagnostics?: {
    collected_at: "always" | "on_failure";
    popups?: import("../whitebox-collector.js").PopupSnapshot[];
    network?: import("../whitebox-collector.js").NetworkLog;
    cookies?: import("../whitebox-collector.js").CookieData[];
    storage?: import("../whitebox-collector.js").StorageSnapshot;
    /** Core Web Vitals + page-load + resource metrics (PR-C / ADR-034). */
    performance?: import("../../agent/signals/performance.js").PerformanceSignal;
    /** Rubric-based vision scoring (PR-D / ADR-034). Only populated
     *  when `cfg.visualScoring` opts in (default `'off'`). */
    visual?: import("../result-schema.js").VisualScoring;
  };
}

// ─────────────────────────────────────────────────────────────
// Open-function shape (test seam)
// ─────────────────────────────────────────────────────────────

export interface OpenedExtractor {
  page: Page;
  context: BrowserContext | null;
  /** False when the settle step ran out of time. Absent when it did not run. */
  settled?: boolean;
  consoleErrors: ConsoleError[];
  /** Run a Stagehand-backed extract call. */
  extract: ExtractCallFn;
  /** Read the current Stagehand metrics snapshot. v3 made `metrics`
   * async (returns `Promise<StagehandMetrics>`), so this is async too. */
  readMetrics: () => Promise<StagehandMetricsSnapshot>;
  /** Optional WhiteboxCollector attached on default open. Test seams
   *  may omit it; extract then skips diagnostics. (PR-B / ADR-034) */
  whitebox?: import("../whitebox-collector.js").WhiteboxCollector;
  /** Optional PerformanceSignalCollector attached on default open path.
   *  Test seams may omit it. (PR-C / ADR-034) */
  performance?: import("../../agent/signals/performance.js").PerformanceSignalCollector;
  close: () => Promise<void>;
}

export interface StagehandMetricsSnapshot {
  extractPromptTokens: number;
  extractCompletionTokens: number;
}

export interface ExtractCallArgs {
  instruction?: string;
  schema?: z.ZodObject;
  selector?: string;
}

export type ExtractCallFn = (args: ExtractCallArgs) => Promise<unknown>;

export type StagehandOpenFn = (cfg: OpenConfig) => Promise<OpenedExtractor>;

export interface OpenConfig {
  url: string;
  viewport: { width: number; height: number };
  locale: string;
  timezone: string;
  userAgent?: string;
  /** The persona's network profile (`slow-3g`, `3g`, ...), emulated on the page. */
  networkProfile?: string;
  headless: boolean;
  timeoutMs: number;
  waitFor: WaitFor;
  /** Wait for the page to settle after `load` (the default wait). */
  settle?: boolean;
  model: string;
}

// ─────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────

export const DEFAULT_PERSONA_ID = "extract-default-desktop";
export const DEFAULT_MODEL = "claude-sonnet-4-6";

/** Resolve the artifacts root with env override. */
export function defaultArtifactsRoot(): string {
  const envDir = process.env.AUDIT_EXTRACTS_DIR;
  if (envDir && envDir.length > 0) return envDir;
  const home =
    process.env.PIXELCHECK_HOME ??
    process.env.AUDIT_HOME ??
    path.join(os.homedir(), ".pixelcheck");
  return path.join(home, "extracts");
}

function makeRunDir(root: string): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const rand = crypto.randomBytes(3).toString("hex");
  const dir = path.join(root, `${ts}-${rand}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// ─────────────────────────────────────────────────────────────
// JSON Schema → Zod (subset)
// ─────────────────────────────────────────────────────────────

const UNSUPPORTED_KEYWORDS: ReadonlySet<string> = new Set([
  "oneOf",
  "anyOf",
  "allOf",
  "not",
  "$ref",
  "patternProperties",
  "dependencies",
  "if",
  "then",
  "else",
  "const",
]);

/**
 * Convert a JSON Schema subset to a Zod schema. The root must describe an
 * object (Stagehand.extract requires `T extends z.ZodObject`).
 *
 * Throws a precise error message identifying which keyword and path
 * tripped the converter, so callers can fix their schema instead of
 * staring at silent partial extraction.
 */
export function jsonSchemaToZod(schema: unknown): z.ZodObject {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error("extract: schema must be a JSON Schema object");
  }
  const root = schema as JsonSchemaSubset;
  const t = pickPrimaryType(root);
  // Allow a bare { properties: {...} } as a convenience — common shorthand.
  if (t !== "object" && !(root.properties && t === undefined)) {
    throw new Error(
      `extract: root schema must have type "object" (got "${t ?? "<missing>"}") — Stagehand.extract requires an object schema`,
    );
  }
  const normalised = { ...root, type: "object" } as JsonSchemaSubset;
  return jsonSchemaToZodInner(normalised, "") as z.ZodObject;
}

function jsonSchemaToZodInner(
  schema: JsonSchemaSubset,
  path: string,
): z.ZodTypeAny {
  for (const key of Object.keys(schema)) {
    if (UNSUPPORTED_KEYWORDS.has(key)) {
      throw new Error(
        `extract: unsupported JSON Schema keyword "${key}" at ${path || "<root>"} — extract supports a subset (type / properties / required / items / enum / description / nullable). Replace or remove it.`,
      );
    }
  }

  let baseType: z.ZodTypeAny;

  // `enum` overrides `type` (matching JSON Schema semantics).
  if (Array.isArray(schema.enum)) {
    if (schema.enum.length === 0) {
      throw new Error(
        `extract: enum at ${path || "<root>"} must have at least one value`,
      );
    }
    if (schema.enum.every((v) => typeof v === "string")) {
      baseType = z.enum(schema.enum as [string, ...string[]]);
    } else {
      baseType = z.union(
        schema.enum.map((v) =>
          z.literal(v as string | number | boolean),
        ) as unknown as readonly [
          z.ZodTypeAny,
          z.ZodTypeAny,
          ...z.ZodTypeAny[]
        ],
      );
    }
  } else {
    const t = pickPrimaryType(schema);
    const isNullable =
      schema.nullable === true ||
      (Array.isArray(schema.type) &&
        schema.type.includes("null") &&
        schema.type.length > 1);

    switch (t) {
      case "object": {
        const props =
          (schema.properties as Record<string, JsonSchemaSubset> | undefined) ??
          {};
        const required = new Set(
          Array.isArray(schema.required) ? (schema.required as string[]) : [],
        );
        const shape: Record<string, z.ZodTypeAny> = {};
        for (const [k, v] of Object.entries(props)) {
          let field = jsonSchemaToZodInner(v, path ? `${path}.${k}` : k);
          if (!required.has(k)) field = field.optional();
          shape[k] = field;
        }
        baseType = z.object(shape);
        break;
      }
      case "string":
        baseType = z.string();
        break;
      case "number":
        baseType = z.number();
        break;
      case "integer":
        baseType = z.number().int();
        break;
      case "boolean":
        baseType = z.boolean();
        break;
      case "null":
        baseType = z.null();
        break;
      case "array": {
        if (!schema.items || typeof schema.items !== "object") {
          throw new Error(
            `extract: array at ${path || "<root>"} requires an "items" schema`,
          );
        }
        baseType = z.array(
          jsonSchemaToZodInner(
            schema.items as JsonSchemaSubset,
            `${path}[]`,
          ),
        );
        break;
      }
      default:
        throw new Error(
          `extract: unsupported type "${t ?? "<missing>"}" at ${path || "<root>"} — supported: object, array, string, number, integer, boolean, null`,
        );
    }

    if (isNullable) baseType = baseType.nullable();
  }

  if (typeof schema.description === "string" && schema.description.length > 0) {
    baseType = baseType.describe(schema.description);
  }

  return baseType;
}

function pickPrimaryType(schema: JsonSchemaSubset): string | undefined {
  if (typeof schema.type === "string") return schema.type;
  if (Array.isArray(schema.type)) {
    // Drop "null" (handled separately) and pick the first concrete type.
    const concrete = (schema.type as string[]).find((s) => s !== "null");
    return concrete;
  }
  return undefined;
}

/**
 * Build a default instruction from the top-level fields of the JSON
 * Schema. Stagehand's extract performs noticeably better with a
 * one-line hint, even when the schema makes the intent obvious — so we
 * generate one when the caller doesn't supply their own.
 */
export function synthesizeInstruction(
  schema: JsonSchemaSubset | undefined,
): string {
  if (!schema || typeof schema !== "object") {
    return "Extract structured data from the page.";
  }
  const props = (schema.properties as Record<string, JsonSchemaSubset>) ?? {};
  const fields = Object.entries(props).map(([name, sub]) => {
    const desc = typeof sub.description === "string" ? sub.description : "";
    return desc ? `${name} (${desc})` : name;
  });
  if (fields.length === 0) {
    return "Extract structured data from the page.";
  }
  return `Extract the following fields from the page: ${fields.join(", ")}.`;
}

// ─────────────────────────────────────────────────────────────
// Primitive
// ─────────────────────────────────────────────────────────────

/**
 * Build the cache-key inputs for an `extract` call. Excludes timeout /
 * headless / artifactsRoot / test seams — those affect performance or
 * file location, not the extracted data itself.
 */
function extractCacheKeyInputs(opts: ExtractOptions): unknown {
  const persona = opts.persona ?? {};
  return {
    url: opts.url,
    schema: opts.schema,
    instruction: opts.instruction,
    selector: opts.selector,
    waitFor: opts.waitFor ?? DEFAULT_WAIT_CACHE_KEY,
    fullPage: opts.fullPage ?? true,
    includeDom: opts.includeDom ?? true,
    includeConsole: opts.includeConsole ?? true,
    viewport: opts.viewport ?? persona.viewport ?? { ...DEFAULT_VIEWPORT },
    locale: persona.locale ?? DEFAULT_LOCALE,
    timezone: persona.timezone ?? DEFAULT_TIMEZONE,
    user_agent: persona.user_agent,
    // The page loads at this speed, so a result at another speed is not this one.
    network_profile: persona.network_profile,
    persona_id: persona.id,
    model: opts.model ?? DEFAULT_MODEL,
    // PR-D / ADR-034: visual scoring inputs alter the result envelope
    // (diagnostics.visual changes verdicts/findings) so they must be
    // part of the cache key.
    visual_scoring: opts.visualScoring ?? "off",
    visual_rubrics: opts.visualRubrics,
    visual_custom_criteria: opts.visualCustomCriteria,
    visual_model: opts.visualModel,
  };
}

export async function extract(opts: ExtractOptions): Promise<ExtractResult> {
  return withResultCache<ExtractResult>({
    primitive: "extract",
    cacheKeyInputs: extractCacheKeyInputs(opts),
    cacheEnabled: cacheEnabledFor(opts.cache, opts.url),
    cacheBust: opts.cacheBust,
    ttlMs: opts.cacheTtlMs,
    compute: () => computeExtract(opts),
  });
}

async function computeExtract(opts: ExtractOptions): Promise<ExtractResult> {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();

  const persona = opts.persona ?? {};
  const personaId = persona.id ?? DEFAULT_PERSONA_ID;
  const viewport = opts.viewport ?? persona.viewport ?? { ...DEFAULT_VIEWPORT };
  const locale = persona.locale ?? DEFAULT_LOCALE;
  const timezone = persona.timezone ?? DEFAULT_TIMEZONE;
  const userAgent = persona.user_agent;
  const waitFor: WaitFor = opts.waitFor ?? "load";
  // Only the default wait gets the settle step; an explicit value is kept as is.
  const settle = opts.waitFor === undefined;
  const headless = opts.headless ?? true;
  const timeoutMs = opts.timeoutMs ?? 30000;
  const includeDom = opts.includeDom ?? true;
  const includeConsole = opts.includeConsole ?? true;
  const fullPage = opts.fullPage ?? true;
  const model = opts.model ?? DEFAULT_MODEL;

  const artifactsRoot = opts.artifactsRoot ?? defaultArtifactsRoot();
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
  const runDir = makeRunDir(artifactsRoot);

  // Convert schema up-front so a malformed JSON Schema fails fast
  // (before we burn ~5 s on Stagehand cold-start).
  let zodSchema: z.ZodObject | undefined;
  if (opts.schema !== undefined) {
    try {
      zodSchema = jsonSchemaToZod(opts.schema);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return errorResult(opts, runDir, personaId, startedAt, t0, msg);
    }
  }

  const instructionUsed = instructionOf(opts);

  let urlFinal = opts.url;
  let title = "";
  let dom: ExtractResult["dom"] = null;
  let consoleSection: ExtractResult["console"] = null;
  let screenshot: ExtractResult["screenshot"] = null;
  let layout: PageLayout | undefined;
  let mayStillBeLoading = false;
  let pageProblem: PageProblem | undefined;
  let data: unknown = null;
  let costUsd = 0;
  let status: ExtractResult["status"] = "ok";
  let errorMsg: string | undefined;
  /** ADR-034 Phase 0 — populated from WhiteboxCollector when default
   *  open path is used. */
  let diagnostics: ExtractResult["diagnostics"] = undefined;

  try {
    const open = opts._openStagehand ?? defaultOpenStagehand;
    const opened = await open({
      url: opts.url,
      viewport,
      locale,
      timezone,
      userAgent,
      networkProfile: persona.network_profile,
      headless,
      timeoutMs,
      waitFor,
      settle,
      model,
    });
    mayStillBeLoading = opened.settled === false;

    try {
      const page = opened.page;
      // The page may have sent the browser somewhere the guard refuses
      // since it settled; nothing is spent on the guard's answer.
      await throwIfGuardRefused(page);
      urlFinal = safePageUrl(page, opts.url);

      const extractFn = opts._callExtract ?? opened.extract;
      try {
        // A reached run or daily cap stops the call before it spends. What
        // the call can cost is held until what it did cost is recorded.
        await withStagehandBudget(model, async () => {
          const before = await opened.readMetrics();
          try {
            data = await extractFn({
              instruction: instructionUsed,
              schema: zodSchema,
              selector: opts.selector,
            });
          } finally {
            const after = await opened.readMetrics();
            const deltaIn = Math.max(0, after.extractPromptTokens - before.extractPromptTokens);
            const deltaOut = Math.max(0, after.extractCompletionTokens - before.extractCompletionTokens);
            if (deltaIn > 0 || deltaOut > 0) costUsd = chargeCompleted(model, deltaIn, deltaOut);
          }
        });
      } catch (err) {
        status = "error";
        errorMsg = describeError(err);
        log.warn(
          { err: errorMsg, url: opts.url, runDir },
          "extract: page.extract() failed",
        );
      }

      // A full-page screenshot does not scroll, so content drawn only when
      // it scrolls into view would be missing from it. An explicit wait_for
      // is used as is: the page is captured as it stands then.
      if (fullPage && settle) await scrollForLazyContent(page, { returnTo: "start" });
      // The title is read with the screenshot, after the scroll. With the
      // default wait, the page is watched until the last read of it below;
      // an explicit wait_for never sets may_still_be_loading. `url_final`
      // stays the address the data was extracted from.
      title = await readTitle(page);
      const captureStart = settle
        ? await startCaptureWatch(page, { url: safePageUrl(page, opts.url), title })
        : null;

      try {
        const buf = await screenshotMasked(page, { fullPage, type: "png" });
        screenshot = saveCapture(buf, path.join(runDir, "screenshot.png"));
      } catch (err) {
        log.warn(
          { err: err instanceof Error ? err.message : String(err) },
          "extract: screenshot failed",
        );
      }

      if (includeDom) {
        try {
          const summary = await withinReadLimit(readDomSummary(page), "summarizing its content");
          dom = {
            interactive_count: summary.totalInteractive,
            headings: summary.headings ?? [],
            summary: summary.outline,
            text_excerpt: summary.textContent || undefined,
          };
        } catch (err) {
          log.warn(
            { err: err instanceof Error ? err.message : String(err) },
            "extract: DOM summary extraction failed",
          );
        }
      }

      // Measured after the DOM summary so the summary's page calls keep
      // their order; a measuring failure leaves `layout` absent.
      layout = await captureLayout({ page, runDir, fullPage, mainCapture: screenshot });
      // A page that changed between the screenshot and these reads gives
      // a result whose parts disagree; say it may still be loading.
      if (captureStart && (await changedSinceCaptureStart(page, captureStart))) mayStillBeLoading = true;

      if (includeConsole) {
        const errs = opened.consoleErrors.slice();
        consoleSection = { errors_count: consoleErrorCount(opened.consoleErrors), errors: errs };
      }

      // Or while the model read it, or while it was captured: then what was
      // extracted and read may be the guard's answer.
      await throwIfGuardRefused(page);

      // Persist the raw extracted payload as artifact for replay / debug.
      try {
        fs.writeFileSync(
          path.join(runDir, "data.json"),
          JSON.stringify(data ?? null, null, 2) + "\n",
          "utf8",
        );
      } catch {
        /* best effort */
      }

      // ADR-034 Phase 0: collect diagnostics before context.close().
      const visualMode = opts.visualScoring ?? "off";
      // extract always makes an LLM call for the data extraction, so
      // `'auto'` runs unconditionally (the bundled visual scoring is
      // proportionally small overhead vs the host extract call).
      const visualDecision = shouldScore({
        mode: visualMode,
        hasGoal: true,
      });
      const visualEnabled = visualMode !== "off";
      if (opened.whitebox || opened.performance || visualEnabled) {
        diagnostics = { collected_at: "always" };
        if (opened.whitebox) {
          try {
            const wb = await opened.whitebox.collect();
            diagnostics.popups = wb.popups;
            diagnostics.network = wb.network;
            diagnostics.cookies = wb.cookies;
            diagnostics.storage = wb.storage;
          } catch (wbErr) {
            log.warn(
              { err: wbErr instanceof Error ? wbErr.message : String(wbErr) },
              "extract: whitebox diagnostics collection failed",
            );
          }
        }
        if (opened.performance) {
          try {
            diagnostics.performance = await opened.performance.snapshot();
          } catch (perfErr) {
            log.warn(
              { err: perfErr instanceof Error ? perfErr.message : String(perfErr) },
              "extract: performance diagnostics collection failed",
            );
          }
        }
        if (visualEnabled) {
          const collector = new VisualCollector({
            rubrics: opts.visualRubrics,
            customCriteria: opts.visualCustomCriteria,
            model: opts.visualModel,
            callVisionImpl: opts._callVision,
          });
          if (!visualDecision.run) {
            diagnostics.visual = collector.skip(visualDecision.reason);
          } else if (!screenshot) {
            diagnostics.visual = collector.skip("no_screenshot");
          } else {
            try {
              const buf = fs.readFileSync(screenshot.path);
              diagnostics.visual = await collector.score(buf);
              costUsd += diagnostics.visual.cost_usd;
            } catch (visErr) {
              log.warn(
                { err: visErr instanceof Error ? visErr.message : String(visErr) },
                "extract: visual scoring failed",
              );
              diagnostics.visual = collector.skip("vision_error");
            }
          }
        }
      }

      pageProblem = await findPageProblem(page, {
        stillLoading: mayStillBeLoading,
        consoleErrors: opened.consoleErrors,
        network: diagnostics?.network,
      });
    } finally {
      await opened.close().catch(() => {});
    }
  } catch (err) {
    status = "error";
    errorMsg = describeError(err, { url: opts.url });
    if (isGuardStop(err)) {
      // What was extracted and read may be the guard's answer in place of the page.
      urlFinal = opts.url;
      title = "";
      data = null;
      dom = null;
      screenshot = null;
      layout = undefined;
      pageProblem = undefined;
    }
    log.warn({ err: errorMsg, url: opts.url, runDir }, "extract: open/navigate failed");
  }

  return {
    schema_version: RESULT_SCHEMA_VERSION,
    url_input: opts.url,
    url_final: urlFinal,
    title,
    loaded_at: startedAt,
    status,
    error: errorMsg,
    engine: "stagehand",
    data,
    schema_used: opts.schema,
    instruction_used: instructionUsed,
    selector_used: opts.selector,
    dom,
    console: consoleSection,
    screenshot,
    ...(layout ? { layout } : {}),
    ...(mayStillBeLoading ? { may_still_be_loading: true } : {}),
    ...(pageProblem ? { page_problem: pageProblem } : {}),
    persona_id: personaId,
    artifacts_dir: runDir,
    cost_usd: costUsd,
    duration_ms: Date.now() - t0,
    ...(diagnostics ? { diagnostics } : {}),
  };
}

/** The caller's instruction, or one made from its schema. */
function instructionOf(opts: ExtractOptions): string | undefined {
  if (typeof opts.instruction === "string" && opts.instruction.length > 0) return opts.instruction;
  return opts.schema ? synthesizeInstruction(opts.schema) : undefined;
}

function errorResult(
  opts: ExtractOptions,
  runDir: string,
  personaId: string,
  startedAt: string,
  t0: number,
  errorMsg: string,
): ExtractResult {
  return {
    schema_version: RESULT_SCHEMA_VERSION,
    url_input: opts.url,
    url_final: opts.url,
    title: "",
    loaded_at: startedAt,
    status: "error",
    error: errorMsg,
    engine: "stagehand",
    data: null,
    schema_used: opts.schema,
    instruction_used: opts.instruction,
    selector_used: opts.selector,
    dom: null,
    console: null,
    screenshot: null,
    persona_id: personaId,
    artifacts_dir: runDir,
    cost_usd: 0,
    duration_ms: Date.now() - t0,
  };
}

// ─────────────────────────────────────────────────────────────
// Read by the AI that called the tool
// ─────────────────────────────────────────────────────────────

/** Most of the page's text a request holds; a file holds all of it. */
export const REQUEST_TEXT_MAX = 20_000;

/** The shape of `data` when the call gave no schema, as Stagehand returns it. */
const FREE_FORM: JsonSchemaSubset = {
  type: "object",
  properties: { extraction: { type: "string" } },
  required: ["extraction"],
};

/** What an extract call without a model keeps until its answer comes. */
export interface ExtractMaterial extends BaseMaterial {
  /** The result as it will be, without the data. */
  result: ExtractResult;
  /** What `data` must look like. */
  schema: JsonSchemaSubset;
}

/** The start of `text` a request holds, cut after a whole line when there is one. */
function firstPart(text: string): string {
  if (text.length <= REQUEST_TEXT_MAX) return text;
  const cut = text.lastIndexOf("\n", REQUEST_TEXT_MAX);
  return text.slice(0, cut > 0 ? cut : REQUEST_TEXT_MAX);
}

/**
 * Open the page and return its text for the calling AI to find the data in.
 * Calls no model and needs no Stagehand. When the page cannot be read, or
 * the schema cannot be used, returns the same error result as
 * {@link extract}.
 */
export async function requestExtract(opts: ExtractOptions): Promise<JudgementRequest | ExtractResult> {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  const personaId = opts.persona?.id ?? DEFAULT_PERSONA_ID;
  const artifactsRoot = opts.artifactsRoot ?? defaultArtifactsRoot();
  fs.mkdirSync(artifactsRoot, { recursive: true, mode: 0o700 });
  const runDir = makeRunDir(artifactsRoot);
  const failed = (error: string): ExtractResult => ({
    ...errorResult(opts, runDir, personaId, startedAt, t0, error),
    engine: "caller",
  });
  const schema = opts.schema ?? FREE_FORM;
  try {
    jsonSchemaToZod(schema);
  } catch (err) {
    return failed(describeError(err));
  }

  let text = "";
  const captured = await (opts._see ?? see)({
    url: opts.url,
    persona: opts.persona,
    viewport: opts.viewport,
    waitFor: opts.waitFor,
    fullPage: opts.fullPage,
    includeDom: opts.includeDom,
    includeConsole: opts.includeConsole,
    timeoutMs: opts.timeoutMs,
    headless: opts.headless,
    artifactsRoot: runDir,
    _read: async (page) => {
      text = await withinReadLimit(readPageText(page, opts.selector), "reading its text");
    },
  });
  const { screenshot } = captured;
  if (captured.status !== "ok" || !screenshot) {
    log.warn({ err: captured.error, url: opts.url, runDir }, "extract: could not read the page");
    return failed(captured.error ?? "extract: the page could not be captured");
  }

  const textFile = path.join(runDir, "page-text.txt");
  await fs.promises.writeFile(textFile, text, { mode: 0o600 });
  const images = await writeImageParts(await fs.promises.readFile(screenshot.path), runDir);
  const instruction = instructionOf(opts);
  const material: ExtractMaterial = {
    images,
    schema,
    result: {
      schema_version: RESULT_SCHEMA_VERSION,
      url_input: captured.url_input,
      url_final: captured.url_final,
      title: captured.title,
      loaded_at: captured.loaded_at,
      status: "ok",
      engine: "caller",
      data: null,
      schema_used: opts.schema,
      instruction_used: instruction,
      selector_used: opts.selector,
      dom: captured.dom,
      console: captured.console,
      screenshot,
      ...(captured.layout ? { layout: captured.layout } : {}),
      ...(captured.may_still_be_loading ? { may_still_be_loading: true } : {}),
      ...(captured.page_problem ? { page_problem: captured.page_problem } : {}),
      persona_id: personaId,
      artifacts_dir: runDir,
      cost_usd: 0,
      duration_ms: Date.now() - t0,
      ...(captured.diagnostics ? { diagnostics: captured.diagnostics } : {}),
    },
  };
  const shownText = firstPart(text);
  const cut = shownText.length < text.length;
  return requestJudgement("extract", material, [], {
    how_to_answer: [
      `Find ${instruction ? "what instruction asks for" : "what you need"} in page_text: the page's visible text, then its headings, links and controls.`,
      ...(cut ? [`It is the first ${shownText.length} of ${text.length} characters; page_text_file has all of them.`] : []),
      "Where the text is not enough, look at the images: open their files, or call extract with this judgement_id and image_part.",
      "Copy values as the page shows them. For what the page does not say, leave out the field, or use null where the format allows it; do not guess.",
      sendAnswer("extract", "to get the data checked against your schema and saved"),
    ].join(" "),
    answer_format: { type: "object", required: ["data"], properties: { data: schema } },
    url_final: captured.url_final,
    title: captured.title,
    ...(instruction ? { instruction } : {}),
    page_text: shownText,
    ...(cut ? { page_text_file: textFile } : {}),
    ...(captured.may_still_be_loading ? { may_still_be_loading: true } : {}),
    ...(captured.page_problem ? { page_problem: captured.page_problem } : {}),
    artifacts_dir: runDir,
  });
}

/** `["plans", 0, "price"]` → `data.plans[0].price`. */
function dataPath(parts: ReadonlyArray<PropertyKey>): string {
  return parts.reduce<string>((at, part) => (typeof part === "number" ? `${at}[${part}]` : `${at}.${String(part)}`), "data");
}

/**
 * The result of the extraction `material` with the calling AI's `answer`.
 * Throws `AnswerError`, and writes nothing, when `data` does not have the
 * shape the call asked for. As with a model, fields the schema does not
 * have are left out.
 */
export function answerExtract(material: ExtractMaterial, answer: unknown): ExtractResult {
  const shape = jsonSchemaToZod(material.schema);
  const given = checkedAnswer("extract", answer, { type: "object", required: ["data"] }, (a) => {
    if (a.data === undefined) return [];
    const issues = shape.safeParse(a.data).error?.issues ?? [];
    return issues.map((issue) => {
      const at = dataPath(issue.path);
      return / received undefined$/.test(issue.message)
        ? `\`${at}\` is required but was not given.`
        : `\`${at}\`: ${issue.message}.`;
    });
  });
  const result: ExtractResult = { ...material.result, data: shape.parse(given.data) };
  for (const [file, value] of [["data.json", result.data], ["extract.json", result]] as const) {
    fs.writeFileSync(path.join(result.artifacts_dir, file), JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  }
  return result;
}

// ─────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────

function safePageUrl(page: Page, fallback: string): string {
  try {
    return page.url();
  } catch {
    return fallback;
  }
}

const defaultOpenStagehand: StagehandOpenFn = async (cfg) => {
  // Loaded here since it is optional, and before launching Chromium, so a
  // missing component leaves nothing running.
  const Stagehand = await requireAgentComponent("`extract`");
  const { launchChromiumWithCdp, attachStagehandToCdp } = await import(
    "../stagehand-wrapper.js"
  );

  // We launch the browser and open the page with Playwright, then attach
  // Stagehand over CDP. The collectors need a Playwright BrowserContext;
  // Stagehand's own V3Context is not one (it has no `.on()`), which is why
  // letting Stagehand launch the browser failed on every call.
  const { browser, cdpWsUrl } = await launchChromiumWithCdp({
    headless: cfg.headless,
  });
  // The caller only gets `close()` once this returns; any throw from here
  // on (navigation timeout, Stagehand init) must close the browser, or
  // Chromium outlives the call inside the long-lived MCP server.
  let opened: OpenedPage | undefined;
  try {
    opened = await openPageOnBrowser(browser, cfg);
    const stagehand = await attachStagehandToCdp(
      Stagehand,
      cdpWsUrl,
      { modelName: cfg.model, apiKey: process.env.ANTHROPIC_API_KEY },
    );
    const playwright = opened;

    return {
      ...playwright,
      extract: (args: ExtractCallArgs) => {
        const instruction = args.instruction ?? "";
        // v3 extract is positional: extract(instruction, schema?, options?).
        // Selector forwarded; page is left to v3's `awaitActivePage()` —
        // passing our Playwright Page errors with "Failed to resolve V3
        // Page from Playwright page".
        const options = args.selector ? { selector: args.selector } : undefined;
        return stagehand.extract(instruction, args.schema, options);
      },
      readMetrics: async () => {
        // v3 made metrics async — fetches from API in BROWSERBASE mode,
        // returns local in LOCAL mode (which is what we use here).
        const m = await stagehand.metrics;
        return {
          extractPromptTokens: m?.extractPromptTokens ?? 0,
          extractCompletionTokens: m?.extractCompletionTokens ?? 0,
        };
      },
      close: async () => {
        // Stagehand only holds a CDP session on a browser it did not
        // launch; close it first, then our context and browser. Its close
        // talks to the browser too, so it gets the same limit as the
        // browser's own close.
        await waitAtMost(stagehand.close({ force: true }));
        await playwright.close();
      },
    };
  } catch (err) {
    if (opened) await opened.close();
    else await closeNow(browser, markerOf(browser), CLOSE_LIMIT_MS);
    throw err;
  }
};
