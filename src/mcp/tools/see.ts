/**
 * `see` — N-1 primitive: one-shot navigation snapshot.
 *
 * MCP-side wrapper for `src/core/primitives/see.ts`. Translates the JSON
 * argument shape into `SeeOptions`, runs the primitive, and returns a
 * stamped JSON `ToolResult` (envelope).
 *
 * Persona resolution (`loadPersonaHints`): when `persona` is given, its
 * viewport, locale, timezone and network speed come from the personas
 * bundled with the package. An unknown id, or a persona folder that cannot
 * be read, runs with see's defaults, and the reply says which were used.
 *
 * Cost-guard: vision calls inside `see` flow through `callVision`, which
 * is already wired to the cost ledger and the per-run AsyncLocalStorage
 * scope. The MCP dispatcher wraps every tool call in
 * `withCostRun`, so this tool inherits run isolation automatically.
 */

import {
  see,
  type SeeOptions,
  type WaitFor,
} from "../../core/primitives/see.js";
import { whoJudges } from "../../core/judgement/request.js";
import { SeeResultSchema } from "../../core/result-schema.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import { pageNotice } from "../page-status-notice.js";
import { withNotice } from "../startup.js";
import { INLINE_IMAGE_ARGS, inlineImage, wantedPart, withInlineImage } from "../inline-image.js";
import { DIAGNOSTICS_ARG, diagnosticsMode, pageReply } from "../diagnostics-brief.js";
import { NETWORK_PROFILE_PARAM, withPersonaNotice } from "../helpers.js";
import { runInPlace, SESSION_ARGS, urlArg, withNotices } from "../session-call.js";
import { SIMULATION_ARGS, simulationArgs, simulationNotice } from "../simulation.js";
import type { ToolDefinition } from "../registry.js";
import { CONSOLE_ERRORS_KEPT } from "../../core/console-errors.js";
import { ZOOM_MAX_SCALE, type ZoomOptions, type ZoomRegion } from "../../core/zoom.js";

const inputSchema = {
  type: "object",
  properties: {
    url: {
      type: "string",
      description: "The URL to load. Leave out in a `session` to look at the page it has open.",
    },
    ...SESSION_ARGS,
    goal: {
      type: "string",
      description:
        "A question about the page. Without an API key it is for you: the reply has it in `goal_for_caller`, with the screenshot. With one, a vision call answers it in `note` and another reads `visual_state` and `key_elements`; about $0.015, more for a long page.",
    },
    persona: {
      type: "string",
      description:
        "Persona id (list_personas shows them). Sets viewport / locale / timezone / network speed. Default: 1280x800 / en-US / UTC.",
    },
    wait_for: {
      type: "string",
      description:
        "Page wait strategy: 'load' | 'domcontentloaded' | 'networkidle' | a CSS selector. Default: 'load', then up to 3 s for the page to settle; the result sets may_still_be_loading when it had not. An explicit value is used as is.",
    },
    network_profile: NETWORK_PROFILE_PARAM,
    viewport_width: {
      type: "number",
      description: "Pixels; needs viewport_height. Overrides the persona's.",
    },
    viewport_height: {
      type: "number",
      description: "Pixels; needs viewport_width. Overrides the persona's.",
    },
    full_page: {
      type: "boolean",
      description:
        "Full-page screenshot vs viewport-only. Default true. On a page wider than the viewport, `layout.horizontal_overflow` is true, `horizontal_scrollable` says whether a visitor can scroll to the rest, and `viewport_screenshot` shows just the viewport.",
    },
    zoom: {
      type: "object",
      description:
        "A close-up, in the reply as an image, instead of the page: the element `selector`, or the area `region` in page pixels. Reads small text. At most 1568x1568 px.",
      properties: {
        selector: { type: "string" },
        region: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } },
        },
        scale: { type: "number", minimum: 1, maximum: ZOOM_MAX_SCALE, description: "Default 2." },
      },
    },
    include_dom: {
      type: "boolean",
      description: "Include DOM summary in the result. Default true; false with zoom.",
    },
    refs: {
      type: "boolean",
      description:
        'In a `session`: number the visible controls, frames and shadow DOM included: `[e8] button "Pay"`. `*` marks those new since the last list. Numbers hold until the next list or page.',
    },
    include_console: {
      type: "boolean",
      description: `Include captured console errors: the first ${CONSOLE_ERRORS_KEPT} distinct ones, with errors_count counting all of them. Default true.`,
    },
    ...INLINE_IMAGE_ARGS,
    diagnostics: DIAGNOSTICS_ARG,
    ...SIMULATION_ARGS,
    timeout_ms: {
      type: "number",
      description: "Per-navigation timeout. Default 30000.",
    },
    headless: {
      type: "boolean",
      description:
        "Run headless. Default true. false needs the full browser: ask the user to run `pixelcheck install --headed` first.",
    },
    cache: {
      type: "boolean",
      description:
        "Result cache. Only applied when `goal` is set (a goal-less see has no LLM cost and risks serving a stale snapshot). Default true, except for localhost and private network addresses, which are cached only when this is true. A cached reply starts with `cache` (`hit: true`, `age_ms`): it describes the page as it was then. Set false to bypass.",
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
  // Treat anything else as a CSS selector.
  return { type: "selector", selector: value };
}

const ZOOM_HELP = 'zoom needs either `selector`, such as {"selector": ".price"}, or `region`, such as {"region": {"x": 0, "y": 400, "width": 600, "height": 300}}';

/** The `zoom` argument. A close-up of nothing in particular is an error: the caller would take the image for it. */
function parseZoom(value: unknown): ZoomOptions | undefined {
  if (value === undefined || value === null) return undefined;
  const bad = (why: string): Error => new Error(`Invalid arguments: ${why}. Fix the call; sending it again unchanged fails the same way.`);
  if (typeof value !== "object" || Array.isArray(value)) throw bad(ZOOM_HELP);
  const { selector, region, scale } = value as Record<string, unknown>;
  const size = typeof scale === "number" && Number.isFinite(scale) ? { scale } : {};
  const hasSelector = typeof selector === "string" && selector.trim().length > 0;
  if (hasSelector === (region !== undefined && region !== null)) throw bad(ZOOM_HELP);
  if (hasSelector) return { selector, ...size };
  const { x, y, width, height } = region as Record<string, unknown>;
  const sides = [x, y, width, height];
  if (!sides.every((n): n is number => typeof n === "number" && Number.isFinite(n)) || (width as number) <= 0 || (height as number) <= 0) {
    throw bad("zoom.region needs the numbers x, y, width and height, and an area larger than 0");
  }
  return { region: { x, y, width, height } as ZoomRegion, ...size };
}

async function handler(args: Record<string, unknown>): Promise<ToolResult<ToolContent>> {
  const url = await urlArg(args);
  const simulated = simulationArgs(args);
  const goal = typeof args.goal === "string" && args.goal.length > 0 ? args.goal : undefined;
  const zoom = parseZoom(args.zoom);
  if (args.refs === true && args.session === undefined) {
    throw new Error(
      "Invalid arguments: `refs` needs a `session`. A call without one closes its browser, and the numbers would stand for nothing. Fix the call; sending it again unchanged fails the same way.",
    );
  }

  const opts: Omit<SeeOptions, "url"> = {
    goal,
    waitFor: parseWaitFor(args.wait_for),
    fullPage: typeof args.full_page === "boolean" ? args.full_page : undefined,
    ...(zoom ? { zoom } : {}),
    ...(args.refs === true ? { refs: true } : {}),
    includeDom: typeof args.include_dom === "boolean" ? args.include_dom : undefined,
    includeConsole:
      typeof args.include_console === "boolean" ? args.include_console : undefined,
    timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
    cache: typeof args.cache === "boolean" ? args.cache : undefined,
    cacheBust: typeof args.cache_bust === "boolean" ? args.cache_bust : undefined,
    cacheTtlMs: typeof args.cache_ttl_ms === "number" ? args.cache_ttl_ms : undefined,
  };

  // Without a model the question is the caller's to answer, from the image.
  const forCaller = goal !== undefined && whoJudges(undefined) === "caller" ? goal : undefined;
  const { result, notices } = await runInPlace("see", args, url, (place) =>
    see({
      ...opts,
      ...simulated,
      ...place,
      ...(forCaller === undefined ? {} : { goal: undefined }),
      ...(place._open ? { cache: false } : {}),
    }),
  );
  const noImage = process.env.PIXELCHECK_INLINE_IMAGE === "0";
  const part = wantedPart(args.inline_image ?? ((forCaller !== undefined || zoom) && !noImage ? true : undefined), args.image_part);
  const image = await inlineImage(result, part);
  const asked =
    forCaller === undefined || result.status !== "ok"
      ? image.result
      : { ...image.result, goal_for_caller: `PixelCheck did not answer this; answer it yourself from the screenshot: ${forCaller}` };
  const reply = pageReply(asked, diagnosticsMode(args.diagnostics));
  const text = stampedTextResult("SeeResult", SeeResultSchema, reply.result);
  const stamped = withNotice(withInlineImage(text, image.blocks), reply.notice);
  const said = withNotice(stamped, simulationNotice(result, args));
  return withNotices(withNotice(said, pageNotice(result)), notices);
}

export const seeTool: ToolDefinition<ToolContent> = {
  name: "see",
  description:
    "Look at a URL once and return a DOM summary, a screenshot, console errors and a one-line summary of page diagnostics (network, cookies, storage, performance, pop-ups). No API key needed. Faster than audit_url / explore_url for one-shot inspection. Each call opens a new browser, so cookies, logins and page state are not kept between calls, unless it names a `session`.",
  kind: "primitive",
  resultSchema: "SeeResult",
  cacheable: true,
  costEstimateUsd: {
    typical: 0,
    min: 0,
    max: 0.06,
    unit: "per_call",
    notes:
      "Free without `goal`, and without an API key. With both: 2 vision calls with Sonnet 4.6, one answering the goal and one reading the page state, about $0.015 for a page that fits one screenshot. A long page is sent to the goal call as up to 9 images, about $0.06 at most. `visual_scoring` adds its own calls. The result cache is engaged only when `goal` is set.",
  },
  sideEffects: ["navigation", "network_egress", "fs_writes_artifacts"],
  requires: { apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
