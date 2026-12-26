/**
 * `extract` — N-4 primitive: schema-bound structured extraction.
 *
 * MCP-side wrapper for `src/core/primitives/extract.ts`. Translates the
 * incoming JSON arguments into ExtractOptions, runs the primitive, and
 * returns a stamped JSON ToolResult (envelope).
 *
 * Who reads the page (`judge_by`): with an API key a model, through
 * Stagehand; without one the reply is a `JudgementRequest` with the page's
 * text, and the AI that called sends the data in a second call
 * (judgement-reply.ts).
 *
 * Schema input: AI clients hand us a JSON Schema object describing the
 * desired payload shape. The primitive's converter accepts a
 * documented subset (object/array/string/number/integer/boolean/null,
 * properties, required, items, enum, description, nullable) and rejects
 * the rest with a precise error message. See ADR-013 for the rationale
 * (no Zod over the wire; no `json-schema-to-zod` dependency; whitelist
 * over best-effort conversion).
 *
 * Persona resolution: identical to the `see` and `act` MCP wrappers
 * (`loadPersonaHints`): the bundled personas supply viewport, locale,
 * timezone and network speed, and an unknown id runs with extract's defaults
 * and says so.
 *
 * Cost-guard: Stagehand-internal LLM cost is captured via metrics
 * snapshots (see primitives/extract.ts) and recorded into the
 * persistent daily ledger. The MCP dispatcher already wraps every
 * tool call in withCostRun, so two parallel `extract` calls
 * served by this server process see independent per-run counters.
 */

import { whoJudges } from "../../core/judgement/request.js";
import { openJudgement } from "../../core/judgement/store.js";
import {
  answerExtract,
  extract,
  requestExtract,
  type ExtractMaterial,
  type ExtractOptions,
  type ExtractResult,
  type JsonSchemaSubset,
} from "../../core/primitives/extract.js";
import type { WaitFor } from "../../core/primitives/see.js";
import { ExtractResultSchema } from "../../core/result-schema.js";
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
import { pageNotice } from "../page-status-notice.js";
import { withNotice } from "../startup.js";
import { markPageText } from "../page-text.js";
import { requireString, loadPersonaHints, withPersonaNotice } from "../helpers.js";
import { DESCRIBED_IN, undescribedArgs, CACHE_ARGS, CONTENT_ARGS, HEADLESS_ARG, LOADING_ARGS, MODEL_ARG, VIEWER_ARGS } from "../page-args.js";
import type { ToolDefinition } from "../registry.js";
import { CONSOLE_ERRORS_KEPT } from "../../core/console-errors.js";

const inputSchema = {
  type: "object",
  properties: {
    url: { type: "string" },
    schema: {
      type: "object",
      description:
        'JSON Schema of the data, root type "object". Read: type, properties, required, items, enum, description, nullable; oneOf, anyOf, allOf, not, $ref and const are refused. Without it `data` is {extraction: string}, by `instruction`.',
      additionalProperties: true,
    },
    instruction: { type: "string", description: "What to find, in words. Default: made from the schema's top-level fields." },
    selector: { type: "string", description: "Read only this part of the page, e.g. `main`." },
    ...undescribedArgs({ ...JUDGEMENT_ARGS, model: MODEL_ARG }),
    ...undescribedArgs({ ...VIEWER_ARGS, ...LOADING_ARGS, ...CONTENT_ARGS, ...CACHE_ARGS }),
    headless: HEADLESS_ARG,
  },
};

const KNOWN_WAIT_LITERALS = new Set(["load", "domcontentloaded", "networkidle"]);

function parseWaitFor(value: unknown): WaitFor | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (KNOWN_WAIT_LITERALS.has(value)) return value as WaitFor;
  return { type: "selector", selector: value };
}

function asObjectOrUndefined(v: unknown): JsonSchemaSubset | undefined {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    return v as JsonSchemaSubset;
  }
  return undefined;
}

/** The reply to an answer: the checked data, without what the caller already has. */
function answeredReply(result: ExtractResult): ToolResult {
  const reply = { ...withoutPage(result), schema_used: undefined, instruction_used: undefined };
  return withNotice(
    stampedTextResult("ExtractResult", ExtractResultSchema, markPageText(reply)),
    savedAs(result, "extract.json"),
  );
}

async function handler(args: Record<string, unknown>): Promise<ToolResult<ToolContent>> {
  if (isFollowUp("extract", args)) return followUpReply("extract", args, answerExtract, answeredReply);
  refuseLoneAnswer("extract", args);
  const url = requireString(args.url, "url");
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  await assertSafeUrlResolved(url);
  const personaId =
    typeof args.persona === "string" && args.persona.length > 0 ? args.persona : undefined;
  const { hints: persona } = await loadPersonaHints(personaId, args.network_profile);

  const schema = asObjectOrUndefined(args.schema);
  const instruction =
    typeof args.instruction === "string" && args.instruction.length > 0
      ? args.instruction
      : undefined;
  const selector =
    typeof args.selector === "string" && args.selector.length > 0
      ? args.selector
      : undefined;

  const opts: ExtractOptions = {
    url,
    schema,
    instruction,
    selector,
    persona,
    waitFor: parseWaitFor(args.wait_for),
    fullPage: typeof args.full_page === "boolean" ? args.full_page : undefined,
    includeDom: typeof args.include_dom === "boolean" ? args.include_dom : undefined,
    includeConsole:
      typeof args.include_console === "boolean" ? args.include_console : undefined,
    timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
    headless: typeof args.headless === "boolean" ? args.headless : undefined,
    model: typeof args.model === "string" && args.model.length > 0 ? args.model : undefined,
    cache: typeof args.cache === "boolean" ? args.cache : undefined,
    cacheBust: typeof args.cache_bust === "boolean" ? args.cache_bust : undefined,
    cacheTtlMs: typeof args.cache_ttl_ms === "number" ? args.cache_ttl_ms : undefined,
  };

  const w = typeof args.viewport_width === "number" ? args.viewport_width : undefined;
  const h = typeof args.viewport_height === "number" ? args.viewport_height : undefined;
  if (w && h) opts.viewport = { width: w, height: h };

  if (whoJudges(args.judge_by) === "caller") {
    const asked = await requestExtract(opts);
    if ("judgement_id" in asked) {
      const { result } = openJudgement<ExtractMaterial>("extract", asked.judgement_id).material;
      return withNotice(await requestReply(asked, args.image_part), pageNotice(result));
    }
    return stampedTextResult("ExtractResult", ExtractResultSchema, markPageText(asked));
  }
  const result = await extract(opts);
  return withNotice(stampedTextResult("ExtractResult", ExtractResultSchema, markPageText(result)), pageNotice(result));
}

export const extractTool: ToolDefinition<ToolContent> = {
  name: "extract",
  description:
    "Pull data from a page into the shape of a JSON Schema you give. No API key: you find the data. The reply (status awaiting_judgement) has the page's visible text with its links, and an answer_format; use the text directly, or call again with judgement_id and answer to have the data checked against your schema and saved. With ANTHROPIC_API_KEY, and `pixelcheck install agent`, a model does it, and the reply holds `data`." +
    DESCRIBED_IN("see", "judge"),
  kind: "primitive",
  resultSchema: "ExtractResult",
  cacheable: true,
  costEstimateUsd: {
    typical: 0.02,
    min: 0,
    max: 0.1,
    unit: "per_call",
    notes:
      "Free when the caller reads the page. With a key, 1 Stagehand extract call. Cost scales with schema complexity and page DOM size. result cache always engaged (key includes url + schema + instruction).",
  },
  sideEffects: ["navigation", "network_egress", "fs_writes_artifacts"],
  requires: { apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
