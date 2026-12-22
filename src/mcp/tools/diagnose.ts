/**
 * `diagnose` — PR-E preset: holistic page-health diagnosis (ADR-034).
 *
 * Single-call commercial-grade audit entry-point. The MCP wrapper:
 *   1. Translates incoming JSON args into DiagnoseOptions.
 *   2. Loads persona hints if a persona id is supplied.
 *   3. Delegates to the `diagnose` primitive (which captures the page
 *      with eager visual scoring, serialises every diagnostics dimension
 *      into a vision-call prompt, parses + validates the structured
 *      output, and computes the overall health score).
 *   4. Stamps a JSON ToolResult (envelope) for the dispatcher.
 *
 * Cost band: ~$0.02-0.04 per call (1 visual-scoring vision call inside
 * see + 1 diagnose vision call). Cacheable so repeated calls on the
 * same URL reuse the prior diagnosis until the cache TTL expires.
 *
 * Cost-guard: both vision calls go through `callVision`, which records
 * usage in the daily ledger. The MCP dispatcher already wraps every
 * tool call in `withCostRun`, so per-run counters stay correct.
 */

import {
  diagnose,
  type DiagnoseOptions,
} from "../../core/primitives/diagnose.js";
import type { WaitFor } from "../../core/primitives/see.js";
import {
  DiagnoseResultSchema,
  type JudgeRubricKind,
  type JudgeCriterionSpec,
} from "../../core/result-schema.js";
import { stampedTextResult, type ToolResult } from "../result.js";
import { pageStatusNotice } from "../page-status-notice.js";
import { withNotice } from "../startup.js";
import { markPageText } from "../page-text.js";
import { loadPersonaHints, withPersonaNotice } from "../helpers.js";
import type { ToolDefinition } from "../registry.js";

const inputSchema = {
  type: "object",
  properties: {
    url: {
      type: "string",
      description:
        "The URL to diagnose. Required. The primitive captures the page (with eager visual scoring), reads every diagnostics dimension (performance / network / popups / cookies / storage / visual), and asks an LLM to produce a structured commercial-grade diagnosis.",
    },
    persona: {
      type: "string",
      description:
        "Optional persona id (list_personas shows them). Drives viewport / locale / timezone for the upstream capture. If omitted, diagnose uses 1280x800 / en-US / UTC.",
    },
    viewport_width: { type: "number", description: "Viewport width in pixels. Used only together with viewport_height; overrides the persona's viewport." },
    viewport_height: { type: "number", description: "Viewport height in pixels. Used only together with viewport_width; overrides the persona's viewport." },
    timeout_ms: {
      type: "number",
      description: "Per-navigation timeout. Default 30000.",
    },
    wait_for: {
      type: "string",
      description:
        "Page wait strategy: 'load' | 'domcontentloaded' | 'networkidle' | a CSS selector. Default: 'load', then up to 3 s for the page to settle; the result sets may_still_be_loading when it had not. An explicit value is used as is.",
    },
    headless: {
      type: "boolean",
      description:
        "Run headless. Default true. false needs the full browser: ask the user to run `pixelcheck install --headed` first.",
    },
    model: {
      type: "string",
      description:
        "LLM model id used for the diagnosis vision call. Default 'claude-sonnet-4-6'. Must be a key in the cost-guard PRICING table.",
    },
    visual_rubrics: {
      type: "array",
      description:
        "Built-in rubrics for the upstream visualScoring='eager' call. Default ['aesthetic']. Allowed values: 'aesthetic', 'dark_pattern', 'custom'.",
      items: { type: "string", enum: ["aesthetic", "dark_pattern", "custom"] },
    },
    visual_custom_criteria: {
      type: "array",
      description:
        "Caller-supplied custom criteria forwarded to the upstream visual scoring call. Each must include id (snake_case), label, description.",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          description: { type: "string" },
        },
        required: ["id", "label", "description"],
      },
    },
    visual_model: {
      type: "string",
      description:
        "Vision model id used for the upstream visual scoring call. Default: same as `model`.",
    },
    cache: {
      type: "boolean",
      description:
        "Result cache. Default true, except for localhost and private network addresses (a dev server changes between calls), which are cached only when this is true. A cached reply starts with `cache` (`hit: true`, `age_ms`): it describes the page as it was then. Set false to bypass for one call.",
    },
    cache_bust: {
      type: "boolean",
      description:
        "Force a fresh compute, but still write the new result to the cache. Default false.",
    },
    cache_ttl_ms: {
      type: "number",
      description:
        "Per-call cache TTL override (ms). Default: AUDIT_RESULT_CACHE_TTL_MS env or 24h.",
    },
  },
  required: ["url"],
};

const KNOWN_WAIT_LITERALS = new Set(["load", "domcontentloaded", "networkidle"]);

function parseWaitFor(value: unknown): WaitFor | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (KNOWN_WAIT_LITERALS.has(value)) return value as WaitFor;
  return { type: "selector", selector: value };
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function asRubrics(v: unknown): JudgeRubricKind[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: JudgeRubricKind[] = [];
  for (const item of v) {
    if (item === "aesthetic" || item === "dark_pattern" || item === "custom") {
      out.push(item);
    }
  }
  return out.length > 0 ? out : undefined;
}

function asCustomCriteria(
  v: unknown,
): Array<Omit<JudgeCriterionSpec, "kind">> | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: Array<Omit<JudgeCriterionSpec, "kind">> = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = asString(o.id);
    const label = asString(o.label);
    const description = asString(o.description);
    if (!id || !label || !description) continue;
    out.push({ id, label, description });
  }
  return out.length > 0 ? out : undefined;
}

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  const url = asString(args.url);
  if (!url) {
    throw new Error("diagnose: `url` is required");
  }
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  await assertSafeUrlResolved(url);

  const personaId = asString(args.persona);
  const { hints: persona } = await loadPersonaHints(personaId);

  const opts: DiagnoseOptions = {
    url,
    persona,
    waitFor: parseWaitFor(args.wait_for),
    timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
    headless: typeof args.headless === "boolean" ? args.headless : undefined,
    model: asString(args.model),
    visualRubrics: asRubrics(args.visual_rubrics),
    visualCustomCriteria: asCustomCriteria(args.visual_custom_criteria),
    visualModel: asString(args.visual_model),
    cache: typeof args.cache === "boolean" ? args.cache : undefined,
    cacheBust: typeof args.cache_bust === "boolean" ? args.cache_bust : undefined,
    cacheTtlMs:
      typeof args.cache_ttl_ms === "number" ? args.cache_ttl_ms : undefined,
  };

  const w = typeof args.viewport_width === "number" ? args.viewport_width : undefined;
  const h = typeof args.viewport_height === "number" ? args.viewport_height : undefined;
  if (w && h) opts.viewport = { width: w, height: h };

  const result = await diagnose(opts);
  return withNotice(stampedTextResult("DiagnoseResult", DiagnoseResultSchema, markPageText(result)), pageStatusNotice(result));
}

export const diagnoseTool: ToolDefinition = {
  name: "diagnose",
  description:
    "Holistic page-health diagnosis (ADR-034 / Phase 0 entrypoint). Captures a URL with eager visual scoring, reads every diagnostics dimension (performance / network / popups / cookies / storage / visual), and produces a commercial-grade structured report: per-finding severity + dimension + confidence + evidence_refs (cited diagnostics paths) + standards_mapping (Core Web Vitals, WCAG, OWASP, GDPR), a 0-100 overall_health_score, per-dimension drill-down scores, and a CTO-readable executive_summary. 2 vision calls per invocation (visual scoring + diagnosis). Needs ANTHROPIC_API_KEY.",
  kind: "preset",
  resultSchema: "DiagnoseResult",
  cacheable: true,
  costEstimateUsd: {
    typical: 0.03,
    min: 0.02,
    max: 0.08,
    unit: "per_call",
    notes:
      "2 vision calls per invocation: 1 for upstream visualScoring='eager' (~$0.005-0.02), 1 for the diagnosis itself (~$0.01-0.06). result cache always engaged (key includes url + persona + visual rubrics + model).",
  },
  sideEffects: ["navigation", "network_egress", "fs_writes_artifacts"],
  requires: { apiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
