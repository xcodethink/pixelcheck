/**
 * Input-schema entries that several page tools take, each worded in one
 * place.
 *
 * The list of tools is read by a model before it does anything, and it held
 * most of these six times. Now `see`, which every server offers, describes
 * them, and the other tools take the same entries undescribed and end their
 * own description with {@link DESCRIBED_IN}. tests/mcp-tool-text.test.ts has
 * the rules that no shortening may lose.
 */
import { CONSOLE_ERRORS_KEPT } from "../core/console-errors.js";
import { DEFAULT_MODELS, DEFAULT_STAGEHAND_MODEL } from "../core/models.js";
import { NETWORK_PROFILE_PARAM } from "./helpers.js";

type Schema = Record<string, unknown>;

/** Who looks at the page. */
export const VIEWER_ARGS = {
  persona: {
    type: "string",
    description: "Persona id, e.g. jp-japanese-pro-desktop: sets viewport, locale, timezone, network speed; those arguments override it. Default: 1280x800, en-US, UTC.",
  },
  network_profile: NETWORK_PROFILE_PARAM,
  viewport_width: { type: "number", description: "Pixels; needs viewport_height." },
  viewport_height: { type: "number", description: "Needs viewport_width." },
} as const satisfies Schema;

/** How a page is opened, and when it counts as loaded. */
export const LOADING_ARGS = {
  timeout_ms: { type: "number", description: "Per page load. Default 30000." },
  wait_for: {
    type: "string",
    description:
      "load, domcontentloaded, networkidle or a CSS selector, used as is. Default: load, then up to 3 s for the page to settle; may_still_be_loading in the reply says it had not.",
  },
  headless: { type: "boolean", description: "false: with a window; ask the user to run `pixelcheck install --headed` first. Default true." },
} as const satisfies Schema;

/** What of the page the reply holds. */
export const CONTENT_ARGS = {
  full_page: {
    type: "boolean",
    description:
      "false: the viewport only. Default true. When the page is wider, `layout.horizontal_overflow` is true, `horizontal_scrollable` says whether a visitor can scroll to the rest, and `viewport_screenshot` shows the viewport.",
  },
  include_dom: { type: "boolean", description: "The page summary. Default true; false with zoom." },
  include_console: { type: "boolean", description: `The first ${CONSOLE_ERRORS_KEPT} different console errors; errors_count counts all. Default true.` },
} as const satisfies Schema;

/** The result cache, which keeps what a model answered. */
export const CACHE_ARGS = {
  cache: {
    type: "boolean",
    description:
      "Let a model's earlier result be the reply, which then starts with `cache` (age_ms) and shows the page as it was. Default true; false for localhost and private addresses.",
  },
  cache_bust: { type: "boolean", description: "true: a fresh result." },
  cache_ttl_ms: { type: "number", description: "How old that result may be. Default 24 h." },
} as const satisfies Schema;

/** The last sentence of a tool whose schema has {@link undescribedArgs} entries: which tool, always there with it, describes them. */
export const DESCRIBED_IN = (...tools: string[]): string => ` Arguments without a description are as in ${tools.map((tool) => `\`${tool}\``).join(" and ")}.`;

function undescribed(schema: unknown): unknown {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return schema;
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "description").map(([key, value]) => [key, undescribed(value)]));
}

/** Entries that another tool describes, without their descriptions. */
export function undescribedArgs<T extends Schema>(args: T): { [K in keyof T]: Schema } {
  return Object.fromEntries(Object.entries(args).map(([name, schema]) => [name, undescribed(schema)])) as { [K in keyof T]: Schema };
}

/** Its own words, though short, in every tool: a call that ignores them opens no page. */
export const HEADLESS_ARG = { type: "boolean", description: "false needs `pixelcheck install --headed`." } as const;

/** The model that judges. */
export const MODEL_ARG = { type: "string", description: `One whose price PixelCheck knows. Default ${DEFAULT_MODELS.critic}; \`extract\`: ${DEFAULT_STAGEHAND_MODEL}.` } as const;

/** A page that is not opened again, for `judge` and each side of `compare`. */
export const CAPTURE_ARG = {
  type: "object",
  description: "A page already captured, from a `see` or `extract` reply; opens no browser.",
  properties: {
    url_input: { type: "string" },
    url_final: { type: "string" },
    title: { type: "string" },
    screenshot_path: { type: "string", description: "PNG, JPEG or WebP, at most 64 MiB." },
    loaded_at: { type: "string" },
  },
  required: ["url_final", "title", "screenshot_path"],
} as const;

/** Criteria of the caller's own. */
export const CRITERIA_ITEMS = {
  type: "object",
  properties: { id: { type: "string" }, label: { type: "string" }, description: { type: "string" } },
  required: ["id", "label", "description"],
} as const;

/** The same in a few words, for the tools next to `judge`. */
export const CRITERIA_SHOWN = { type: "array", description: "Your own criteria: [{id, label, description}].", items: { type: "object" } } as const;
