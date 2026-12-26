/**
 * `judge` — N-8 primitive: rubric-driven page critic.
 *
 * MCP-side wrapper for `src/core/primitives/judge.ts`. Translates the
 * incoming JSON arguments into JudgeOptions, runs the primitive, and
 * returns a stamped JSON ToolResult (envelope).
 *
 * Rubrics: callers may pick built-in rubrics (`aesthetic`,
 * `dark_pattern`) and/or supply a `custom_criteria` array. The
 * primitive's `resolveCriteria` dedupes rubric kinds and criterion ids
 * across both sources, and rejects calls that would yield zero
 * criteria (so the tool never silently returns an empty verdict).
 *
 * Who judges (`judge_by`): with an API key one vision call does; without
 * one the reply is a `JudgementRequest`, and the AI that called sends its
 * answer in a second call (judgement-reply.ts).
 *
 * Cost-guard: the single vision call is recorded into the daily ledger
 * by `callVision`. The MCP dispatcher already wraps every tool call in
 * `withCostRun`, so two parallel `judge` invocations on this
 * server process see independent per-run counters.
 */

import { whoJudges } from "../../core/judgement/request.js";
import {
  answerJudge,
  judge,
  requestJudge,
  type JudgeOptions,
  type JudgeResult,
  type ExistingCapture,
} from "../../core/primitives/judge.js";
import type { WaitFor } from "../../core/primitives/see.js";
import {
  JudgeResultSchema,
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
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import { withNotice } from "../startup.js";
import { markPageText } from "../page-text.js";
import { pageNotice } from "../page-status-notice.js";
import { loadPersonaHints, NETWORK_PROFILE_PARAM, withPersonaNotice } from "../helpers.js";
import type { ToolDefinition } from "../registry.js";

const inputSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "The page to judge. Give `url` or `capture`; `capture` wins." },
    capture: {
      type: "object",
      description: "A page already captured: a prior `see` or `extract` result. No browser is opened.",
      properties: {
        url_input: { type: "string" },
        url_final: { type: "string" },
        title: { type: "string" },
        screenshot_path: {
          type: "string",
          description: "A PNG, JPEG or WebP file of at most 64 MiB.",
        },
        loaded_at: { type: "string" },
      },
      required: ["url_final", "title", "screenshot_path"],
    },
    rubrics: {
      type: "array",
      description:
        "Default ['aesthetic']: visual hierarchy, typography, alignment, contrast, spacing, polish, density, brand cohesion. 'dark_pattern': 12 tricks such as hidden costs, fake urgency and pre-selected options.",
      items: { type: "string", enum: ["aesthetic", "dark_pattern", "custom"] },
    },
    custom_criteria: {
      type: "array",
      description: "Your own criteria, scored after the rubrics'. `id` in snake_case.",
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
    ...JUDGEMENT_ARGS,
    persona: {
      type: "string",
      description:
        "Persona id (list_personas shows them). Sets viewport / locale / timezone / network speed for the upstream `see` capture. Default: 1280x800 / en-US / UTC.",
    },
    network_profile: NETWORK_PROFILE_PARAM,
    viewport_width: { type: "number", description: "Pixels; needs viewport_height. Overrides the persona's." },
    viewport_height: { type: "number", description: "Pixels; needs viewport_width. Overrides the persona's." },
    full_page: { type: "boolean", description: "Full-page screenshot vs viewport-only. Default true." },
    include_dom: { type: "boolean", description: "Include DOM summary in the result. Default true." },
    include_console: { type: "boolean", description: "Include console errors. Default true." },
    timeout_ms: { type: "number", description: "Per-navigation timeout. Default 30000." },
    wait_for: {
      type: "string",
      description:
        "Page wait strategy: 'load' | 'domcontentloaded' | 'networkidle' | a CSS selector. Default: 'load', then up to 3 s for the page to settle. An explicit value is used as is.",
    },
    headless: {
      type: "boolean",
      description:
        "Run headless. Default true. false needs the full browser: ask the user to run `pixelcheck install --headed` first.",
    },
    model: {
      type: "string",
      description:
        "LLM model id used for the vision call. Default 'claude-sonnet-4-6'. Must be a key in the cost-guard PRICING table.",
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

function asCapture(v: unknown): ExistingCapture | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const urlFinal = asString(o.url_final);
  const title = typeof o.title === "string" ? o.title : undefined;
  const screenshotPath = asString(o.screenshot_path);
  if (!urlFinal || title === undefined || !screenshotPath) return undefined;
  return {
    url_input: asString(o.url_input),
    url_final: urlFinal,
    title,
    screenshot_path: screenshotPath,
    loaded_at: asString(o.loaded_at),
  };
}

/**
 * Whether a call with `args` opens a page: it has a `url` and no usable
 * `capture`, since a capture wins over the URL.
 */
export function opensPage(args: Record<string, unknown>): boolean {
  return asString(args.url) !== undefined && asCapture(args.capture) === undefined;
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

/** The reply to an answer: the checked scores, without what the caller already has. */
function answeredReply(result: JudgeResult): ToolResult {
  const { verdicts, findings, summary, ...page } = withoutPage(result);
  const reply = { ...markPageText(page), criteria: [], verdicts, findings, summary };
  return withNotice(stampedTextResult("JudgeResult", JudgeResultSchema, reply), savedAs(result, "judge.json"));
}

async function handler(args: Record<string, unknown>): Promise<ToolResult<ToolContent>> {
  if (isFollowUp("judge", args)) return followUpReply("judge", args, answerJudge, answeredReply);
  refuseLoneAnswer("judge", args);
  const url = asString(args.url);
  const capture = asCapture(args.capture);
  if (!url && !capture) {
    throw new Error("judge: either `url` or `capture` is required");
  }
  if (url) {
    const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
    await assertSafeUrlResolved(url);
  }

  const personaId = asString(args.persona);
  const { hints: persona } = await loadPersonaHints(personaId, args.network_profile);

  const opts: JudgeOptions = {
    url,
    capture,
    rubrics: asRubrics(args.rubrics),
    customCriteria: asCustomCriteria(args.custom_criteria),
    persona,
    waitFor: parseWaitFor(args.wait_for),
    fullPage: typeof args.full_page === "boolean" ? args.full_page : undefined,
    includeDom: typeof args.include_dom === "boolean" ? args.include_dom : undefined,
    includeConsole:
      typeof args.include_console === "boolean" ? args.include_console : undefined,
    timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
    headless: typeof args.headless === "boolean" ? args.headless : undefined,
    model: asString(args.model),
    cache: typeof args.cache === "boolean" ? args.cache : undefined,
    cacheBust: typeof args.cache_bust === "boolean" ? args.cache_bust : undefined,
    cacheTtlMs: typeof args.cache_ttl_ms === "number" ? args.cache_ttl_ms : undefined,
  };

  const w = typeof args.viewport_width === "number" ? args.viewport_width : undefined;
  const h = typeof args.viewport_height === "number" ? args.viewport_height : undefined;
  if (w && h) opts.viewport = { width: w, height: h };

  if (whoJudges(args.judge_by) === "caller") {
    const asked = await requestJudge(opts);
    if ("judgement_id" in asked) return withNotice(await requestReply(asked, args.image_part), pageNotice({ page_problem: asked.page_problem }));
    return stampedTextResult("JudgeResult", JudgeResultSchema, markPageText(asked));
  }
  const result = await judge(opts);
  return withNotice(stampedTextResult("JudgeResult", JudgeResultSchema, markPageText(result)), pageNotice(result));
}

export const judgeTool: ToolDefinition<ToolContent> = {
  name: "judge",
  description:
    "Review one page by a rubric: a score from 0 to 10 per criterion with a reason, and the problems found, with where they are. Without an API key you are the judge: the reply has status awaiting_judgement, the page's images, the criteria and an answer_format; look, then tell your user, or call again with judgement_id and answer for a checked, averaged and saved result. With ANTHROPIC_API_KEY one vision call judges instead.",
  kind: "primitive",
  resultSchema: "JudgeResult",
  cacheable: true,
  costEstimateUsd: {
    typical: 0.02,
    min: 0,
    max: 0.06,
    unit: "per_call",
    notes:
      "Free when the caller judges. With a key, 1 vision call per invocation regardless of rubric count, and the result cache is engaged (key includes url|capture-bytes + rubrics + criteria + persona + model).",
  },
  sideEffects: ["navigation", "network_egress", "fs_writes_artifacts"],
  requires: { apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
