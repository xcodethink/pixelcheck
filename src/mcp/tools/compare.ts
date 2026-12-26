/**
 * `compare` — N-3 primitive: A/B page comparison.
 *
 * MCP-side wrapper for `src/core/primitives/compare.ts`. Translates the
 * incoming JSON arguments into CompareOptions, runs the primitive, and
 * returns a stamped JSON ToolResult (envelope).
 *
 * Who judges (`judge_by`): with an API key a vision model; without one the
 * reply is a `JudgementRequest`, and the AI that called sends its answer in
 * a second call (judgement-reply.ts).
 *
 * Mode, when a model judges: default `double_blind` (3 vision calls — 2 parallel judges then
 * 1 synthesis call; free of anchoring bias). `fast` collapses to a
 * single side-by-side call for cost-sensitive batch use.
 *
 * Cost-guard: every vision call is recorded into the daily ledger by
 * callVision. The MCP dispatcher already wraps each tool call in
 * withCostRun, so two parallel `compare` invocations on this
 * server process see independent per-run counters.
 */

import { whoJudges } from "../../core/judgement/request.js";
import {
  answerCompare,
  compare,
  requestCompare,
  type CompareOptions,
  type CompareResult,
  type CompareSideInput,
} from "../../core/primitives/compare.js";
import { explainProblem } from "../../core/block-page.js";
import type { ExistingCapture } from "../../core/primitives/judge.js";
import type { WaitFor } from "../../core/primitives/see.js";
import {
  CompareResultSchema,
  type CompareMode,
  type JudgeCriterionSpec,
  type JudgeRubricKind,
} from "../../core/result-schema.js";
import {
  followUpReply,
  isFollowUp,
  JUDGEMENT_ARGS,
  refuseLoneAnswer,
  requestReply,
  savedAs,
} from "../judgement-reply.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import { withNotice } from "../startup.js";
import { markPageText } from "../page-text.js";
import { loadPersonaHints, withPersonaNotice, personaArg } from "../helpers.js";
import { DESCRIBED_IN, undescribedArgs, CAPTURE_ARG, CONTENT_ARGS, CRITERIA_ITEMS, HEADLESS_ARG, LOADING_ARGS, MODEL_ARG, VIEWER_ARGS } from "../page-args.js";
import type { ToolDefinition } from "../registry.js";

/** One page of the two. */
const SIDE = {
  type: "object",
  description: "One page. Give `url` or `capture`; `capture` wins.",
  properties: {
    url: { type: "string" },
    capture: CAPTURE_ARG,
    ...undescribedArgs({ persona: VIEWER_ARGS.persona, viewport_width: VIEWER_ARGS.viewport_width, viewport_height: VIEWER_ARGS.viewport_height }),
  },
};

/** The second page takes what the first does, which says it. */
const OTHER_SIDE = { ...undescribedArgs({ side: SIDE }).side, description: "The other page, as `a`." };

const inputSchema = {
  type: "object",
  properties: {
    a: SIDE,
    b: OTHER_SIDE,
    mode: {
      type: "string",
      enum: ["double_blind", "fast"],
      description:
        "For a model. double_blind (default): 3 vision calls, each side judged alone at full resolution, then compared. fast: 1 call sees both, scaled down: small text may not be legible, and scores are drawn towards the difference.",
    },
    rubrics: {
      type: "array",
      items: { type: "string", enum: ["aesthetic", "dark_pattern", "custom"] },
      description: "As in `judge`. Default aesthetic.",
    },
    custom_criteria: {
      type: "array",
      description: "Your own criteria, as in `judge`.",
      items: CRITERIA_ITEMS,
    },
    ...undescribedArgs({ ...JUDGEMENT_ARGS, model: MODEL_ARG }),
    ...undescribedArgs({ network_profile: VIEWER_ARGS.network_profile, ...CONTENT_ARGS, ...LOADING_ARGS }),
    headless: HEADLESS_ARG,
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
 * Whether the side `v` opens a page: it has a `url` and no usable `capture`,
 * since a capture wins over the URL.
 */
export function sideOpensPage(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return asString(o.url) !== undefined && asCapture(o.capture) === undefined;
}

async function asSideInput(
  v: unknown,
  label: string,
  networkProfile: unknown,
): Promise<CompareSideInput> {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new Error(`compare: side ${label} must be an object`);
  }
  const o = v as Record<string, unknown>;
  const url = asString(o.url);
  const capture = asCapture(o.capture);
  if (!url && !capture) {
    throw new Error(`compare: side ${label} requires either url or capture`);
  }
  if (url) {
    const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
    await assertSafeUrlResolved(url);
  }
  const personaId = asString(o.persona);
  const { hints: persona } = await loadPersonaHints(personaId, networkProfile);

  const w = typeof o.viewport_width === "number" ? o.viewport_width : undefined;
  const h = typeof o.viewport_height === "number" ? o.viewport_height : undefined;

  const side: CompareSideInput = { url, capture, persona };
  if (w && h) side.viewport = { width: w, height: h };
  return side;
}

function asMode(v: unknown): CompareMode | undefined {
  if (v === "double_blind" || v === "fast") return v;
  return undefined;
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

/** Which sides are not the page that was asked for. */
function sidesNotice(result: Partial<CompareResult>): string | null {
  const lines = (["a", "b"] as const).flatMap((side) => {
    const problem = result[`side_${side}`]?.page_problem;
    return problem ? [`Side ${side}: ${explainProblem(problem)}`] : [];
  });
  return lines.length > 0 ? lines.join("\n") : null;
}

/** The reply to an answer: the winners worked out from it, without what the caller already has. */
function answeredReply(result: CompareResult): ToolResult {
  const { per_criterion, summary, not_scored, ...pages } = result;
  const reply = { ...markPageText(pages), criteria: [], per_criterion, summary, not_scored };
  const first = result.first_side ?? "a";
  return withNotice(
    stampedTextResult("CompareResult", CompareResultSchema, reply),
    `The first page was side ${first}, the second side ${first === "a" ? "b" : "a"}. ${savedAs(result, "compare.json")}`,
  );
}

const compareReply = (result: CompareResult): ToolResult =>
  withNotice(stampedTextResult("CompareResult", CompareResultSchema, markPageText(result)), sidesNotice(result));

async function handler(args: Record<string, unknown>): Promise<ToolResult<ToolContent>> {
  if (isFollowUp("compare", args)) return followUpReply("compare", args, answerCompare, answeredReply);
  refuseLoneAnswer("compare", args);
  if (!args.a) throw new Error("compare: `a` is required");
  if (!args.b) throw new Error("compare: `b` is required");

  const a = await asSideInput(args.a, "a", args.network_profile);
  const b = await asSideInput(args.b, "b", args.network_profile);

  const opts: CompareOptions = {
    a,
    b,
    mode: asMode(args.mode),
    rubrics: asRubrics(args.rubrics),
    customCriteria: asCustomCriteria(args.custom_criteria),
    waitFor: parseWaitFor(args.wait_for),
    fullPage: typeof args.full_page === "boolean" ? args.full_page : undefined,
    includeDom: typeof args.include_dom === "boolean" ? args.include_dom : undefined,
    includeConsole:
      typeof args.include_console === "boolean" ? args.include_console : undefined,
    timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
    headless: typeof args.headless === "boolean" ? args.headless : undefined,
    model: asString(args.model),
  };

  if (whoJudges(args.judge_by) === "caller") {
    const asked = await requestCompare(opts);
    if ("judgement_id" in asked) return requestReply(asked, args.image_part);
    return compareReply(asked);
  }
  const result = await compare(opts);
  return compareReply(result);
}

export const compareTool: ToolDefinition<ToolContent> = {
  name: "compare",
  description:
    "Compare two pages by a rubric: scores and a winner (a, b or tie) per criterion with a reason, the overall winner and the main difference. No API key: you are the judge. The reply (status awaiting_judgement) shows both pages, in random order, with the criteria and an answer_format; look, then tell your user, or call again with judgement_id and answer to have the winners worked out from your scores, and saved. With ANTHROPIC_API_KEY a vision model judges, each side alone too." +
    DESCRIBED_IN("see", "judge"),
  kind: "primitive",
  resultSchema: "CompareResult",
  cacheable: false,
  costEstimateUsd: {
    typical: 0.06,
    min: 0,
    max: 0.18,
    unit: "per_call",
    notes:
      "Free when the caller judges. With a key, double_blind: 2 judge calls + 1 synthesis call (~3× judge cost). fast: 1 side-by-side call (~1× judge cost, anchored). Cache: compare itself is NOT cached, but each side's `judge` sub-call IS cached transparently — repeat compares with the same A & B pay only the synthesis call.",
  },
  sideEffects: ["navigation", "network_egress", "fs_writes_artifacts"],
  requires: { apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler, (args) =>
    (["a", "b"] as const).map((side) => {
      const o = args[side];
      const id = o && typeof o === "object" && !Array.isArray(o) ? personaArg(o as Record<string, unknown>) : undefined;
      return { label: `Side ${side}`, id };
    }),
  ),
};
