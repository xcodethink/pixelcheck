/**
 * Shared MCP `ToolResult` shape and helpers for emitting one.
 *
 * Kept separate from `server.ts` so per-tool modules under `src/mcp/tools/`
 * can construct results without taking a transitive dependency on the
 * full server lifecycle.
 *
 * The `stampedTextResult` path is the canonical exit for any tool whose
 * payload has a stable result schema: it runs the payload through
 * `validateResult` (warn-not-throw) and leaves out what is of no use to
 * the AI that called (reply-shape.ts).
 *
 * It is also where an execution failure becomes `isError: true`. A tool
 * that could not do its job (the page did not open, the vision call
 * failed, the audit crashed) says so in the result it returns; this module
 * turns that into the MCP error flag and a reply short enough that a
 * client does not cut the reason off.
 */

import type { z } from "zod";
import { attachSchemaVersion, validateResult } from "../core/result-schema.js";
import { shapeReply } from "./reply-shape.js";

/** A text block in a tool reply. */
export interface TextContent {
  type: "text";
  text: string;
}

/** An image in a tool reply: its bytes in base64 and their media type. */
export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export type ToolContent = TextContent | ImageContent;

/**
 * A tool reply. `C` is the kind of block it may hold: text unless a tool
 * says otherwise. A tool that can reply with an image declares
 * `ToolDefinition<ToolContent>` and returns `ToolResult<ToolContent>`; the
 * server passes either kind through unchanged.
 */
export interface ToolResult<C extends ToolContent = TextContent> {
  content: C[];
  isError?: boolean;
}

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

export function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/**
 * Upper bound on the text of a failure reply. Claude Code keeps only the
 * first and last 5,000 characters of a failed tool reply longer than about
 * 11,000, so a longer reply can lose the reason in the middle.
 */
export const FAILURE_REPLY_MAX_CHARS = 5000;

/** The longest `error` a failure reply carries, so the URL and screenshot
 *  path that follow it stay near the top of the reply. */
const FAILURE_ERROR_MAX_CHARS = 500;

/**
 * Results whose tool works on a URL and can fail at run time. For these,
 * `status: "error"` (primitives) or `execution_failed: true` (audit_url,
 * explore_url) means the tool did not do its job.
 *
 * Other stamped results are left alone: `get_last_report` returns a past
 * history entry whose own status describes that past run, not this call.
 */
const EXECUTION_RESULTS = new Set([
  "SeeResult",
  "ActResult",
  "ExtractResult",
  "JudgeResult",
  "CompareResult",
  "DiagnoseResult",
  "AuditUrlResult",
  "ExploreUrlResult",
]);

/** Keys a failure reply leads with, in this order, when present. */
const FAILURE_LEAD_KEYS = [
  "error",
  "error_code",
  "url_input",
  "screenshot",
  "screenshot_path",
  "status",
  "execution_failed",
  "url_final",
  "side_a",
  "side_b",
  "report_json",
  "report_html",
  "artifacts_dir",
] as const;

/** Keys a compare side leads with. */
const SIDE_LEAD_KEYS = ["url_input", "screenshot", "url_final", "title"] as const;

type Json = Record<string, unknown>;

function isPlainObject(v: unknown): v is Json {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * True when `value`, returned by the tool whose result schema is
 * `resultName`, reports that the tool did not do its job.
 *
 * An audit that ran to completion and found serious problems has
 * `status: "fail"` and is not a failure here: the tool worked and the
 * page did not pass.
 */
export function isExecutionFailure(resultName: string, value: unknown): boolean {
  if (!EXECUTION_RESULTS.has(resultName) || !isPlainObject(value)) return false;
  return value.status === "error" || value.execution_failed === true;
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Remove terminal colour codes, which a model reads as noise. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

/** The first non-empty line of an error message, without colour codes. */
export function firstErrorLine(message: string): string {
  const line = stripAnsi(message)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line ?? "";
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Rebuild `obj` with `lead` keys first, the rest in their original order. */
function leadWith(obj: Json, lead: readonly string[]): Json {
  const out: Json = {};
  for (const k of lead) if (k in obj) out[k] = obj[k];
  for (const k of Object.keys(obj)) if (!(k in out)) out[k] = obj[k];
  return out;
}

/** Arrays cut to `maxItems` and strings to `maxChars`, at every depth.
 *  Objects keep all their keys, so required fields survive. Counts stored
 *  alongside lists (`errors_count`, `request_count`) are numbers and pass
 *  through, so they still report the full totals. */
function shrink(value: unknown, maxItems: number, maxChars: number): unknown {
  if (typeof value === "string") return truncate(value, maxChars);
  if (Array.isArray(value)) {
    return value.slice(0, maxItems).map((v) => shrink(v, maxItems, maxChars));
  }
  if (isPlainObject(value)) {
    const out: Json = {};
    for (const [k, v] of Object.entries(value)) out[k] = shrink(v, maxItems, maxChars);
    return out;
  }
  return value;
}

/** A screenshot reduced to what a failure reply needs: where it is. The
 *  dropped fields (bytes, width, height) are optional in the schema. */
function slimScreenshot(shot: unknown): unknown {
  if (!isPlainObject(shot) || typeof shot.path !== "string" || typeof shot.sha256 !== "string") {
    return shot;
  }
  return { path: shot.path, sha256: shot.sha256 };
}

/**
 * The failure reply's base shape: reason first, then where to look.
 *
 * Parts of a result that only matter when the call worked are emptied
 * here regardless of size. A compare side's embedded judge result and a
 * judge's echoed rubric (`criteria`) are thousands of characters that say
 * nothing about why the call failed; a successful side judge is cached, so
 * a retry does not pay for it again. Screenshots keep their path and hash.
 */
function failureBase(stamped: Json): Json {
  const out: Json = { ...stamped };
  if ("screenshot" in out) out.screenshot = slimScreenshot(out.screenshot);
  if (typeof out.error === "string") {
    out.error = truncate(stripAnsi(out.error).trim(), FAILURE_ERROR_MAX_CHARS);
  } else {
    out.error = "The tool did not complete and recorded no reason.";
  }
  if (Array.isArray(out.criteria)) out.criteria = [];
  for (const side of ["side_a", "side_b"] as const) {
    const s = out[side];
    if (isPlainObject(s)) {
      out[side] = leadWith(
        { ...s, judge: null, screenshot: slimScreenshot(s.screenshot) },
        SIDE_LEAD_KEYS,
      );
    }
  }
  return leadWith(out, FAILURE_LEAD_KEYS);
}

/**
 * Successively smaller versions of a failure reply. Each step keeps the
 * result valid against its schema: it only drops optional fields, nulls
 * nullable ones, and shortens lists and strings.
 */
function* failureCandidates(base: Json): Generator<{ value: Json; note?: string }> {
  yield { value: base };

  if (isPlainObject(base.diagnostics)) {
    // The path of the file with the full diagnostics stays whole.
    const { file } = base.diagnostics;
    const short = { ...(shrink(base.diagnostics, 5, 300) as Json), ...(file === undefined ? {} : { file }) };
    yield {
      value: { ...base, diagnostics: short },
      note: "diagnostics lists cut to 5 entries",
    };
  }

  const dropped: string[] = [];
  const withoutBulk: Json = { ...base };
  if ("diagnostics" in withoutBulk) {
    delete withoutBulk.diagnostics;
    dropped.push("diagnostics");
  }
  if (withoutBulk.dom != null) {
    withoutBulk.dom = null;
    dropped.push("dom");
  }
  if (dropped.length > 0) {
    yield { value: withoutBulk, note: `${dropped.join(" and ")} omitted` };
  }

  // The lead keys (reason, URLs, screenshot and report paths) stay whole:
  // a shortened path is a wrong path.
  const lead = new Set<string>(FAILURE_LEAD_KEYS);
  const everythingShort: Json = {};
  for (const [k, v] of Object.entries(withoutBulk)) {
    everythingShort[k] = lead.has(k) ? v : shrink(v, 3, 200);
  }
  yield {
    value: everythingShort,
    note: [...dropped.map((d) => `${d} omitted`), "lists and text shortened"].join(", "),
  };
}

/**
 * Render a failed result as the text of an MCP error reply: valid JSON for
 * the result's schema, at most FAILURE_REPLY_MAX_CHARS characters, with the
 * reason, the URL and the screenshot path (when there is one) at the top.
 * When detail had to be cut, a second line of `error` says what was cut.
 *
 * Written without indentation: a failure reply is read for its first few
 * fields, and indentation alone can push a second screenshot path (a
 * compare has one per side) past the first 1,000 characters.
 */
export function formatFailureReply<T>(schema: z.ZodType<T>, stamped: Json): string {
  const base = failureBase(stamped);
  // A candidate that fits but does not validate is kept as a fallback: the
  // producer's payload may already have drifted from its schema, and the
  // shortening steps cannot repair that.
  let fitsButInvalid: string | undefined;
  for (const candidate of failureCandidates(base)) {
    const value = candidate.note
      ? {
          ...candidate.value,
          error: `${String(candidate.value.error)}\n(Reply shortened to stay under ${FAILURE_REPLY_MAX_CHARS} characters: ${candidate.note}.)`,
        }
      : candidate.value;
    const text = JSON.stringify(value);
    if (text.length > FAILURE_REPLY_MAX_CHARS) continue;
    if (schema.safeParse(value).success) return text;
    fitsButInvalid ??= text;
  }
  if (fitsButInvalid !== undefined) return fitsButInvalid;
  // No step fits: a result with lead fields thousands of characters long.
  // Send the reason alone rather than JSON cut mid-value.
  return truncate(String(base.error), FAILURE_REPLY_MAX_CHARS);
}

/**
 * Build a ToolResult whose JSON body has been passed through `validateResult`,
 * whole and stamped with `schema_version`, and then through `shapeReply`,
 * which leaves out that stamp and other fields unless `PIXELCHECK_REPLY=v4`.
 * Arrays and scalars are returned unchanged (no envelope wrapping).
 *
 * Validation runs in safeParse mode; mismatches log a warn line via
 * the result-schema logger and the original payload still flows through.
 * v1.0.0 is observe-only; never block the caller on schema drift.
 *
 * When the result reports an execution failure (see `isExecutionFailure`),
 * the reply is flagged `isError: true` and rendered by `formatFailureReply`.
 *
 * The JSON is written without indentation: a model reads it as well, and in
 * an ordinary `see` reply the indentation was a fifth of the characters.
 */
export function stampedTextResult<T>(resultName: string, schema: z.ZodType<T>, value: T): ToolResult {
  const stamped = attachSchemaVersion(value);
  validateResult(resultName, schema, stamped);
  const shown = shapeReply(resultName, stamped);
  if (isExecutionFailure(resultName, shown)) {
    return errorResult(formatFailureReply(schema, shown as Json));
  }
  return textResult(JSON.stringify(cacheHitFirst(shown)));
}

/**
 * A result served from the result cache describes the page as it was when
 * it was cached, `cache.age_ms` ago. Its `cache` field is moved to the
 * start of the reply so that is the first thing read, not a line at the
 * end of a long result. Only the order changes; the fields are the same.
 */
export function cacheHitFirst<T>(value: T): T {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const { cache, ...rest } = value as Record<string, unknown>;
  if (cache === null || typeof cache !== "object" || (cache as { hit?: unknown }).hit !== true) {
    return value;
  }
  return { cache, ...rest } as T;
}
