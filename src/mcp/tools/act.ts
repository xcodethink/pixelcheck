/**
 * `act` — N-2 primitive: execute a sequence of actions on a URL.
 *
 * MCP-side wrapper for `src/core/primitives/act.ts`. Translates the
 * incoming JSON arguments into ActOptions, runs the primitive, and
 * returns a stamped JSON ToolResult (envelope).
 *
 * Persona resolution: identical to the `see` MCP wrapper
 * (`loadPersonaHints`): the bundled personas supply viewport, locale,
 * timezone and network speed, and an unknown id runs with act's defaults
 * and says so.
 *
 * Cost-guard: vision spend (note steps and Stagehand-internal LLM calls)
 * inherits from the dispatcher's withCostRun scope. The persistent ledger
 * is shared via the file lock inside recordUsage. See ADR-008 / ADR-009.
 */

import {
  act,
  type ActOptions,
  type ActStep,
} from "../../core/primitives/act.js";
import type { WaitFor } from "../../core/primitives/see.js";
import { ActResultSchema } from "../../core/result-schema.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import { pageStatusNotice } from "../page-status-notice.js";
import { withNotice } from "../startup.js";
import { INLINE_IMAGE_ARGS, inlineImage, wantedPart, withInlineImage } from "../inline-image.js";
import { DIAGNOSTICS_ARG, diagnosticsMode, pageReply } from "../diagnostics-brief.js";
import { requireString, NETWORK_PROFILE_PARAM, withPersonaNotice } from "../helpers.js";
import { runInPlace, SESSION_ARGS, sessionArg, urlArg, withNotices } from "../session-call.js";
import { SessionArgumentError } from "../../core/session/index.js";
import type { ToolDefinition } from "../registry.js";
import { CONSOLE_ERRORS_KEPT } from "../../core/console-errors.js";

/**
 * One step. A field's description names in brackets the step types that use
 * it; the others drop it, the argument check says so, and the call's time
 * limit counts it only for those types.
 */
export const stepShape = {
  type: "object",
  description:
    "A single action. type=goto/click/fill/press/wait/wait_for/scroll/screenshot are deterministic (no LLM). type=act runs natural-language Stagehand action; type=note runs one vision call to answer a question about the current screen.",
  properties: {
    type: {
      type: "string",
      enum: [
        "goto",
        "click",
        "fill",
        "press",
        "wait",
        "wait_for",
        "scroll",
        "screenshot",
        "act",
        "note",
      ],
    },
    url: { type: "string", description: "[goto] Target URL." },
    selector: {
      type: "string",
      description:
        "[click/fill/wait_for/scroll] CSS selector. [press] Optional — if absent, key is sent to the page-level keyboard.",
    },
    value: { type: "string", description: "[fill] Value to type into the input." },
    key: { type: "string", description: "[press] Key name, e.g. 'Enter' or 'Tab'." },
    ms: {
      type: "number",
      description: "[wait] Milliseconds to sleep.",
    },
    state: {
      type: "string",
      enum: ["visible", "attached", "hidden"],
      description: "[wait_for] Element state to wait for. Default 'visible'.",
    },
    delta_y: {
      type: "number",
      description: "[scroll] Pixels to scroll by (negative = up). Ignored if to_bottom=true.",
    },
    to_bottom: {
      type: "boolean",
      description: "[scroll] Scroll all the way to document.body.scrollHeight.",
    },
    label: {
      type: "string",
      description:
        "[screenshot] Filename label, slugified into <label>.png under the artefacts directory; a name already used in the call gets -2, -3 and so on. Default 'step-<index>'.",
    },
    full_page: {
      type: "boolean",
      description: "[screenshot] Full-page vs viewport-only. Default true.",
    },
    instruction: {
      type: "string",
      description:
        "[act] Natural-language instruction passed to Stagehand's act() — e.g. 'Click the Sign Up button in the navigation'.",
    },
    goal: {
      type: "string",
      description:
        "[note] Question to answer about the current screen. Costs ~$0.005 per note step.",
    },
    timeout_ms: {
      type: "number",
      description: "[goto/click/fill/press/wait_for/scroll] Per-action timeout. Default 30000.",
    },
    wait_for: {
      type: "string",
      description:
        "[goto] Page wait strategy: 'load' | 'domcontentloaded' | 'networkidle' | a CSS selector (treated as wait_for_selector). Default 'load'.",
    },
  },
  required: ["type"],
};

/**
 * The most steps one call may run. A step that calls a model costs money,
 * and the cost guard is checked between calls, not over the whole list;
 * this keeps one call's worst case bounded.
 */
export const MAX_ACT_STEPS = 100;

const inputSchema = {
  type: "object",
  properties: {
    url: {
      type: "string",
      description:
        "Initial URL to load before the first step runs. Leave out in a `session` to go on with the page it has open.",
    },
    ...SESSION_ARGS,
    steps: {
      type: "array",
      description: `Ordered sequence of actions, at most ${MAX_ACT_STEPS}.`,
      maxItems: MAX_ACT_STEPS,
      items: stepShape,
    },
    persona: {
      type: "string",
      description:
        "Persona id (list_personas shows them). Sets viewport / locale / timezone / network speed. Default: 1280x800 / en-US / UTC.",
    },
    network_profile: NETWORK_PROFILE_PARAM,
    viewport_width: { type: "number", description: "Pixels; needs viewport_height. Overrides the persona's." },
    viewport_height: { type: "number", description: "Pixels; needs viewport_width. Overrides the persona's." },
    full_page: {
      type: "boolean",
      description:
        "Final screenshot full-page vs viewport-only. Default true. On a page wider than the viewport, `layout.horizontal_overflow` is true, `horizontal_scrollable` says whether a visitor can scroll to the rest, and `viewport_screenshot` shows just the viewport.",
    },
    include_dom: {
      type: "boolean",
      description: "Include final DOM summary. Default true.",
    },
    include_console: {
      type: "boolean",
      description: `Include captured console errors: the first ${CONSOLE_ERRORS_KEPT} distinct ones, with errors_count counting all of them. Default true.`,
    },
    ...INLINE_IMAGE_ARGS,
    diagnostics: DIAGNOSTICS_ARG,
    timeout_ms: {
      type: "number",
      description: "Default per-action timeout. Default 30000.",
    },
    wait_for: {
      type: "string",
      description:
        "Initial-navigation wait strategy: 'load' | 'domcontentloaded' | 'networkidle' | a CSS selector. Default: 'load', then up to 3 s for the page to settle, and again after a click, fill, press or act step when a capture comes next; the result sets may_still_be_loading when it had not. An explicit value is used as is, and no step is waited for.",
    },
    headless: {
      type: "boolean",
      description:
        "Run headless. Default true. false needs the full browser: ask the user to run `pixelcheck install --headed` first.",
    },
    stop_on_error: {
      type: "boolean",
      description:
        "Stop the loop on first failed step and mark remaining steps as 'skipped'. Default true.",
    },
    engine: {
      type: "string",
      enum: ["playwright", "stagehand"],
      description:
        "Force the engine. Default: auto — 'stagehand' if any step.type='act', else 'playwright'.",
    },
  },
  required: ["steps"],
};

const KNOWN_WAIT_LITERALS = new Set(["load", "domcontentloaded", "networkidle"]);

function parseWaitFor(value: unknown): WaitFor | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (KNOWN_WAIT_LITERALS.has(value)) return value as WaitFor;
  return { type: "selector", selector: value };
}

function asObject(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function coerceSteps(raw: unknown): ActStep[] {
  if (!Array.isArray(raw)) {
    throw new Error("steps must be an array");
  }
  if (raw.length > MAX_ACT_STEPS) {
    throw new Error(
      `steps has ${raw.length} entries; one act call runs at most ${MAX_ACT_STEPS}. Split the sequence into several calls.`,
    );
  }
  const out: ActStep[] = [];
  for (let i = 0; i < raw.length; i++) {
    const s = asObject(raw[i]);
    if (!s) throw new Error(`steps[${i}] must be an object`);
    const t = s.type;
    if (typeof t !== "string") throw new Error(`steps[${i}].type must be a string`);
    out.push(coerceStep(s, i));
  }
  return out;
}

function coerceStep(s: Record<string, unknown>, i: number): ActStep {
  const t = s.type as string;
  switch (t) {
    case "goto":
      return {
        type: "goto",
        url: requireString(s.url, `steps[${i}].url`),
        wait_for: parseWaitFor(s.wait_for),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "click":
      return {
        type: "click",
        selector: requireString(s.selector, `steps[${i}].selector`),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "fill":
      return {
        type: "fill",
        selector: requireString(s.selector, `steps[${i}].selector`),
        value: requireString(s.value, `steps[${i}].value`),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "press":
      return {
        type: "press",
        key: requireString(s.key, `steps[${i}].key`),
        selector: typeof s.selector === "string" ? s.selector : undefined,
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "wait":
      if (typeof s.ms !== "number") throw new Error(`steps[${i}].ms must be a number`);
      return { type: "wait", ms: s.ms };
    case "wait_for":
      return {
        type: "wait_for",
        selector: requireString(s.selector, `steps[${i}].selector`),
        state: typeof s.state === "string" ? (s.state as "visible" | "attached" | "hidden") : undefined,
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "scroll":
      return {
        type: "scroll",
        selector: typeof s.selector === "string" ? s.selector : undefined,
        delta_y: typeof s.delta_y === "number" ? s.delta_y : undefined,
        to_bottom: typeof s.to_bottom === "boolean" ? s.to_bottom : undefined,
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "screenshot":
      return {
        type: "screenshot",
        label: typeof s.label === "string" ? s.label : undefined,
        full_page: typeof s.full_page === "boolean" ? s.full_page : undefined,
      };
    case "act":
      return {
        type: "act",
        instruction: requireString(s.instruction, `steps[${i}].instruction`),
      };
    case "note":
      return {
        type: "note",
        goal: requireString(s.goal, `steps[${i}].goal`),
      };
    default:
      throw new Error(`steps[${i}].type unknown: ${t}`);
  }
}

async function handler(args: Record<string, unknown>): Promise<ToolResult<ToolContent>> {
  const url = await urlArg(args);
  const steps = coerceSteps(args.steps);
  // Validate goto step URLs too
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  for (const step of steps) {
    if (step.type === "goto") await assertSafeUrlResolved(step.url);
  }
  if (sessionArg(args) !== undefined) refuseStagehand(steps, args.engine);

  const opts: Omit<ActOptions, "url"> = {
    steps,
    waitFor: parseWaitFor(args.wait_for),
    fullPage: typeof args.full_page === "boolean" ? args.full_page : undefined,
    includeDom: typeof args.include_dom === "boolean" ? args.include_dom : undefined,
    includeConsole:
      typeof args.include_console === "boolean" ? args.include_console : undefined,
    timeoutMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
    stopOnError:
      typeof args.stop_on_error === "boolean" ? args.stop_on_error : undefined,
    engine:
      args.engine === "playwright" || args.engine === "stagehand"
        ? args.engine
        : undefined,
  };

  const { result, notices } = await runInPlace("act", args, url, (place) => act({ ...opts, ...place }));
  const image = await inlineImage(result, wantedPart(args.inline_image, args.image_part));
  const reply = pageReply(image.result, diagnosticsMode(args.diagnostics));
  const text = stampedTextResult("ActResult", ActResultSchema, reply.result);
  const stamped = withNotice(withInlineImage(text, image.blocks), reply.notice);
  return withNotices(withNotice(stamped, pageStatusNotice(result)), notices);
}

/**
 * Stagehand, which carries out natural-language steps, starts a browser of
 * its own and cannot work in a session's.
 */
function refuseStagehand(steps: ActStep[], engine: unknown): void {
  const at = steps.findIndex((step) => step.type === "act");
  if (at === -1 && engine !== "stagehand") return;
  const what = at === -1 ? 'engine "stagehand"' : `steps[${at}] (type "act", a natural-language step)`;
  throw new SessionArgumentError(
    `${what} does not work in a session: it needs a browser of its own. Nothing was run. ` +
      "Use click, fill, press and the other fixed steps with a selector from dom.summary, or leave out `session`. " +
      'A "note" step, which asks a question about the page, does work in a session.',
  );
}

export const actTool: ToolDefinition<ToolContent> = {
  name: "act",
  description:
    "Execute a sequence of actions on a URL: goto / click / fill / press / wait / wait_for / scroll / screenshot, plus AI steps `act` (Stagehand natural language) and `note` (one vision call). Returns per-step status, final DOM summary, console errors, and a final screenshot. Engine auto-selects: Stagehand only if any step.type='act'. The `act` and `note` steps need ANTHROPIC_API_KEY; the other steps need no key. Each call opens a new browser, so cookies, logins and page state are not kept between calls, unless it names a `session`.",
  kind: "primitive",
  resultSchema: "ActResult",
  cacheable: false,
  costEstimateUsd: {
    typical: 0.01,
    min: 0,
    max: 0.05,
    unit: "per_step",
    notes:
      "Deterministic steps (goto/click/fill/press/wait/...) cost $0. AI steps: `act` ~$0.005-0.02 (Stagehand), `note` ~$0.005 (1 vision call). Total = sum across steps. NOT cached — act is state-changing.",
  },
  sideEffects: [
    "navigation",
    "state_changing",
    "network_egress",
    "fs_writes_artifacts",
  ],
  requires: { apiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
