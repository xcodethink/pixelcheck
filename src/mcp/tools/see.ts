/**
 * `see` primitive: one-shot navigation snapshot.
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
import { DEFAULT_MODELS, modelLabel } from "../../core/models.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import { pageNotice } from "../page-status-notice.js";
import { withNotice } from "../startup.js";
import { INLINE_IMAGE_ARGS, inlineImage, wantedPart, withInlineImage } from "../inline-image.js";
import { DIAGNOSTICS_ARG, diagnosticsMode, pageReply } from "../diagnostics-brief.js";
import { withPersonaNotice } from "../helpers.js";
import { CACHE_ARGS, CONTENT_ARGS, LOADING_ARGS, VIEWER_ARGS } from "../page-args.js";
import { runInPlace, SESSION_ARGS, urlArg, withNotices } from "../session-call.js";
import { SIMULATION_ARGS, simulationArgs, simulationNotice } from "../simulation.js";
import type { ToolDefinition } from "../registry.js";
import { elementIn } from "./act.js";
import type { ElementTarget } from "../../core/refs/target.js";
import { ZOOM_MAX_SCALE, type ZoomOptions, type ZoomRegion } from "../../core/zoom.js";

const inputSchema = {
  type: "object",
  properties: {
    url: { type: "string", description: "In a `session`: leave out for the page it has open." },
    ...SESSION_ARGS,
    goal: {
      type: "string",
      description:
        "A question about the page. No API key: it is for you, in `goal_for_caller`. With a key a model answers in `note` and fills `visual_state` and `key_elements`; about $0.015, more for a long page.",
    },
    ...VIEWER_ARGS,
    ...LOADING_ARGS,
    ...CONTENT_ARGS,
    zoom: {
      type: "object",
      description:
        "A close-up instead, as an image in the reply, to read small text: the element `selector`, find or ref as in act, or the area `region` in page pixels. At most 1568x1568 px.",
      properties: {
        selector: { type: "string" },
        find: { type: "object" },
        ref: { type: "string" },
        region: {
          type: "object",
          properties: { x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } },
        },
        scale: { type: "number", minimum: 1, maximum: ZOOM_MAX_SCALE, description: "Default 2." },
      },
    },
    refs: {
      type: "boolean",
      description:
        'In a `session`: number the visible controls, also in frames and shadow DOM: `[e8] button "Pay"`, `*` when new since the last list. Valid until the next list or page.',
    },
    ...INLINE_IMAGE_ARGS,
    diagnostics: DIAGNOSTICS_ARG,
    ...SIMULATION_ARGS,
    ...CACHE_ARGS,
  },
};

const KNOWN_WAIT_LITERALS = new Set(["load", "domcontentloaded", "networkidle"]);

function parseWaitFor(value: unknown): WaitFor | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (KNOWN_WAIT_LITERALS.has(value)) return value as WaitFor;
  // Treat anything else as a CSS selector.
  return { type: "selector", selector: value };
}

const ZOOM_HELP =
  'zoom needs one of `selector`, such as {"selector": ".price"}, `find`, such as {"find": {"role": "button", "name": "Save"}}, `ref`, such as {"ref": "e8"}, or `region`, such as {"region": {"x": 0, "y": 400, "width": 600, "height": 300}}';

/** The `zoom` argument. A close-up of nothing in particular is an error: the caller would take the image for it. */
function parseZoom(value: unknown, inSession: boolean): ZoomOptions | undefined {
  if (value === undefined || value === null) return undefined;
  const bad = (why: string): Error => new Error(`Invalid arguments: ${why}. Fix the call; sending it again unchanged fails the same way.`);
  if (typeof value !== "object" || Array.isArray(value)) throw bad(ZOOM_HELP);
  const { region, scale } = value as Record<string, unknown>;
  const size = typeof scale === "number" && Number.isFinite(scale) ? { scale } : {};
  const element = elementIn(value as Record<string, unknown>, "zoom");
  const hasRegion = region !== undefined && region !== null;
  if (Object.keys(element).length + Number(hasRegion) !== 1 || element.selector?.trim() === "") throw bad(ZOOM_HELP);
  if (element.ref !== undefined && !inSession) {
    throw bad("zoom.ref is a number that only holds in a `session`, and this call opens a page of its own. Name the element with `find` or `selector`");
  }
  if (!hasRegion) return { ...(element as ElementTarget), ...size };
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
  const zoom = parseZoom(args.zoom, args.session !== undefined);
  if (args.refs === true && args.session === undefined) {
    throw new Error(
      "Invalid arguments: `refs` needs a `session`. A call without one closes its browser, and the numbers would stand for nothing.\nFix the call; sending it again unchanged fails the same way.",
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
    "Open a URL and look at it: the page summary (headings, controls, visible text), a screenshot file, console errors, layout, and a line on network, cookies, storage, performance and pop-ups. No API key needed. A call keeps no cookies, logins or page state, unless it names a `session`.",
  kind: "primitive",
  resultSchema: "SeeResult",
  cacheable: true,
  costEstimateUsd: {
    typical: 0,
    min: 0,
    max: 0.06,
    unit: "per_call",
    notes:
      `Free without \`goal\`, and without an API key. With both: 2 vision calls with ${modelLabel(DEFAULT_MODELS.critic)}, one answering the goal and one reading the page state, about $0.015 for a page that fits one screenshot. A long page is sent to the goal call as up to 9 images, about $0.06 at most. \`visual_scoring\` adds its own calls. The result cache is engaged only when \`goal\` is set.`,
  },
  sideEffects: ["navigation", "network_egress", "fs_writes_artifacts"],
  requires: { apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
