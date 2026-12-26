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
 * Who judges (`judge_by`): with an API key a vision model; without one the
 * reply is a `JudgementRequest`, and the AI that called sends its answer in
 * a second call (judgement-reply.ts).
 *
 * Cost band with a model: ~$0.02-0.04 per call (1 visual-scoring vision call inside
 * see + 1 diagnose vision call). Cacheable so repeated calls on the
 * same URL reuse the prior diagnosis until the cache TTL expires.
 *
 * Cost-guard: both vision calls go through `callVision`, which records
 * usage in the daily ledger. The MCP dispatcher already wraps every
 * tool call in `withCostRun`, so per-run counters stay correct.
 */

import { whoJudges } from "../../core/judgement/request.js";
import { openJudgement } from "../../core/judgement/store.js";
import {
  answerDiagnose,
  diagnose,
  requestDiagnose,
  type DiagnoseMaterial,
  type DiagnoseOptions,
  type DiagnoseResult,
} from "../../core/primitives/diagnose.js";
import type { WaitFor } from "../../core/primitives/see.js";
import {
  DiagnoseResultSchema,
  type JudgeRubricKind,
  type JudgeCriterionSpec,
} from "../../core/result-schema.js";
import {
  followUpReply,
  isFollowUp,
  JUDGEMENT_ARGS,
  refuseLoneAnswer,
  requestReply,
  savedAs,
  withoutPage,
} from "../judgement-reply.js";
import { WAIT_ARG } from "../job-calls.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import { pageNotice } from "../page-status-notice.js";
import { withNotice } from "../startup.js";
import { markPageText } from "../page-text.js";
import { loadPersonaHints, NETWORK_PROFILE_PARAM, withPersonaNotice } from "../helpers.js";
import type { ToolDefinition } from "../registry.js";

const inputSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "The page to diagnose." },
    ...JUDGEMENT_ARGS,
    persona: {
      type: "string",
      description:
        "Persona id (list_personas shows them). Sets viewport / locale / timezone / network speed. Default: 1280x800 / en-US / UTC.",
    },
    network_profile: NETWORK_PROFILE_PARAM,
    viewport_width: { type: "number", description: "Pixels; needs viewport_height. Overrides the persona's." },
    viewport_height: { type: "number", description: "Pixels; needs viewport_width. Overrides the persona's." },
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
        "How the page's looks are scored, as `rubrics` in `judge`. Default ['aesthetic'].",
      items: { type: "string", enum: ["aesthetic", "dark_pattern", "custom"] },
    },
    visual_custom_criteria: {
      type: "array",
      description:
        "Your own criteria for its looks, as in `judge`.",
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
        "Model id for scoring the looks. Default: same as `model`.",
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
    ...WAIT_ARG,
  },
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

/** The reply to an answer: the checked findings and scores, without what the caller already has. */
function answeredReply(result: DiagnoseResult): ToolResult {
  const { executive_summary, findings, dropped_findings, ...page } = withoutPage(result);
  const reply = { ...markPageText(page), executive_summary, findings, dropped_findings };
  return withNotice(stampedTextResult("DiagnoseResult", DiagnoseResultSchema, reply), savedAs(result, "diagnose.json"));
}

async function handler(args: Record<string, unknown>): Promise<ToolResult<ToolContent>> {
  if (isFollowUp("diagnose", args)) return followUpReply("diagnose", args, answerDiagnose, answeredReply);
  refuseLoneAnswer("diagnose", args);
  const url = asString(args.url);
  if (!url) {
    throw new Error("diagnose: `url` is required");
  }
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  await assertSafeUrlResolved(url);

  const personaId = asString(args.persona);
  const { hints: persona } = await loadPersonaHints(personaId, args.network_profile);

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

  if (whoJudges(args.judge_by) === "caller") {
    const asked = await requestDiagnose(opts);
    if ("judgement_id" in asked) {
      const { subject } = openJudgement<DiagnoseMaterial>("diagnose", asked.judgement_id).material;
      return withNotice(await requestReply(asked, args.image_part), pageNotice({ ...subject, status: "ok" }));
    }
    return stampedTextResult("DiagnoseResult", DiagnoseResultSchema, markPageText(asked));
  }
  const result = await diagnose(opts);
  return withNotice(stampedTextResult("DiagnoseResult", DiagnoseResultSchema, markPageText(result)), pageNotice(result));
}

export const diagnoseTool: ToolDefinition<ToolContent> = {
  name: "diagnose",
  description:
    "What is wrong with one page, why, and how to fix it: findings with severity, evidence and the standard they break (Core Web Vitals, WCAG, OWASP, GDPR), from its speed, network, cookies, storage and looks, and a health score from 0 to 100. Loads the page 3 times, to time it. Without an API key you are the judge: the reply has status awaiting_judgement, the page's images, its measurements and an answer_format; look, then tell your user, or call again with judgement_id and answer for a checked, scored and saved report. With ANTHROPIC_API_KEY 2 vision calls judge instead.",
  kind: "preset",
  resultSchema: "DiagnoseResult",
  cacheable: true,
  costEstimateUsd: {
    typical: 0.03,
    min: 0,
    max: 0.08,
    unit: "per_call",
    notes:
      "Free when the caller judges. With a key, 2 vision calls per invocation: 1 for upstream visualScoring='eager' (~$0.005-0.02), 1 for the diagnosis itself (~$0.01-0.06). result cache always engaged (key includes url + persona + visual rubrics + model).",
  },
  sideEffects: ["navigation", "network_egress", "fs_writes_artifacts"],
  requires: { apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
