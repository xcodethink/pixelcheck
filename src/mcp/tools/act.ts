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
import type { DialogAnswer } from "../../core/dialogs.js";
import { checkTargets, type DragEnd, type ElementTarget, type FindBy, type PossibleTarget } from "../../core/refs/target.js";
import type { OptionChoice } from "../../core/page-operations.js";
import type { WaitFor } from "../../core/primitives/see.js";
import { checkSaveTest, savedTestText, type SaveTest } from "../../core/codegen/save-test.js";
import { checkUploads, MAX_UPLOAD_FILES } from "../../core/upload-guard.js";
import { ActResultSchema } from "../../core/result-schema.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "../result.js";
import { pageNotice } from "../page-status-notice.js";
import { withNotice } from "../startup.js";
import { INLINE_IMAGE_ARGS, inlineImage, wantedPart, withInlineImage } from "../inline-image.js";
import { DIAGNOSTICS_ARG, diagnosticsMode, pageReply } from "../diagnostics-brief.js";
import { requireString, NETWORK_PROFILE_PARAM, withPersonaNotice } from "../helpers.js";
import { runInPlace, SESSION_ARGS, sessionArg, urlArg, withNotices } from "../session-call.js";
import { SIMULATION_ARGS, simulationArgs, simulationNotice } from "../simulation.js";
import { SessionArgumentError } from "../../core/session/index.js";
import type { ToolDefinition } from "../registry.js";
import { CONSOLE_ERRORS_KEPT } from "../../core/console-errors.js";

/** A field that takes one value, or an array of them. */
const ONE_OR_SEVERAL = (type: "string" | "number"): { type: string[]; items: { type: string } } => ({
  type: [type, "array"],
  items: { type },
});

/**
 * One step. A field's description names in brackets the step types that use
 * it; the others drop it, the argument check says so, and the call's time
 * limit counts it only for those types.
 */
export const stepShape = {
  type: "object",
  description:
    "One action. `act` and `note` call a model; every other type is deterministic.",
  properties: {
    type: {
      type: "string",
      enum: [
        "goto",
        "click",
        "fill",
        "fill_secret",
        "press",
        "hover",
        "select",
        "upload",
        "drag",
        "tab",
        "back",
        "offline",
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
        "[click/fill/fill_secret/hover/select/upload/wait_for/scroll] CSS selector. [press] Optional — if absent, key is sent to the page-level keyboard.",
    },
    find: {
      type: "object",
      properties: { role: { type: "string" }, name: { type: "string" } },
      required: ["role"],
      description:
        "[click/fill/fill_secret/press/hover/select/upload/scroll] Instead of selector: the element's role and name, e.g. {role: 'button', name: 'Save'}. Fails with a list when several fit.",
    },
    ref: {
      type: "string",
      description: "[click/fill/fill_secret/press/hover/select/upload/scroll] Instead of selector, in a `session`: its number in see's last refs.list, e.g. 'e8'.",
    },
    value: {
      ...ONE_OR_SEVERAL("string"),
      description: "[fill] Value to type into the input. [select] The option's value attribute.",
    },
    secret: {
      type: "string",
      description:
        "[fill_secret] Name of a password the user added with `pixelcheck secret add`. PixelCheck types it, only on its own site, and does not show it to you. Needs a `session` with a `profile`.",
    },
    field: { type: "string", enum: ["password", "username"], description: "[fill_secret] Which part of it. Default password." },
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
      description: "[scroll] Scroll to the bottom.",
    },
    index: {
      ...ONE_OR_SEVERAL("number"),
      description: "[select] The option's place, from 0. [tab] The tab's number, from 0.",
    },
    files: {
      type: "array",
      items: { type: "string" },
      maxItems: MAX_UPLOAD_FILES,
      description: "[upload] Paths of files in the project folder.",
    },
    from: { type: ["string", "object"], description: "[drag] What to drag: a selector, {ref} or {find}." },
    to: { type: ["string", "object"], description: "[drag] Where to drop it." },
    do: {
      type: "string",
      enum: ["list", "switch", "close"],
      description: "[tab] The steps after a switch work in that tab.",
    },
    offline: { type: "boolean", description: "[offline] false: connect again. Default true." },
    label: {
      ...ONE_OR_SEVERAL("string"),
      description:
        "[select] The option's text; give one of label, value and index, an array for several. [screenshot] File name without .png; one already used in the call gets -2, -3 and so on. Default 'step-<index>'.",
    },
    full_page: {
      type: "boolean",
      description: "[screenshot] Full-page vs viewport-only. Default true.",
    },
    instruction: {
      type: "string",
      description:
        "[act] What to do, in words, e.g. 'Click the Sign Up button in the navigation'.",
    },
    goal: {
      type: "string",
      description:
        "[note] Question to answer about the current screen. Costs ~$0.005 per note step.",
    },
    timeout_ms: {
      type: "number",
      description:
        "[goto/click/fill/fill_secret/press/hover/select/upload/drag/tab/back/wait_for/scroll] Per-action timeout. Default 30000.",
    },
    wait_for: {
      type: "string",
      description:
        "[goto] Page wait strategy: 'load' | 'domcontentloaded' | 'networkidle' | a CSS selector. Default 'load'.",
    },
    on_dialog: {
      type: "string",
      enum: ["accept", "dismiss"],
      description: "How to answer an alert, confirm or prompt that opens during this step. Default: dismiss.",
    },
    prompt_text: { type: "string", description: "What to enter in a prompt; needs on_dialog: 'accept'." },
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
    ...SIMULATION_ARGS,
    save_test: {
      type: "object",
      description:
        "When every step worked, write them to the project as a Playwright test, e.g. {\"file\": \"tests/e2e/checkout.spec.ts\", \"name\": \"checkout works\"}. Secrets become environment variables. overwrite: true replaces the file.",
      properties: { file: { type: "string" }, name: { type: "string" }, overwrite: { type: "boolean" } },
      required: ["file"],
    },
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
        "Default true. false needs the full browser: ask the user to run `pixelcheck install --headed` first.",
    },
    stop_on_error: {
      type: "boolean",
      description:
        "Stop the loop on first failed step and mark remaining steps as 'skipped'. Default true.",
    },
    engine: {
      type: "string",
      enum: ["playwright", "stagehand"],
      description: "Force the engine. By default the steps decide.",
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
    out.push({ ...coerceStep(s, i), ...dialogAnswer(s, i) });
  }
  return out;
}

function dialogAnswer(s: Record<string, unknown>, i: number): DialogAnswer {
  const on_dialog = s.on_dialog === "accept" || s.on_dialog === "dismiss" ? s.on_dialog : undefined;
  if (typeof s.prompt_text !== "string") return on_dialog ? { on_dialog } : {};
  if (on_dialog !== "accept") {
    throw new Error(`steps[${i}].prompt_text is entered only in a prompt that is accepted: add on_dialog: "accept".`);
  }
  return { on_dialog, prompt_text: s.prompt_text };
}

/** `val` when it is a `type`, or an array of them; undefined when it is not given. */
function oneOrSeveral<T extends "string" | "number">(val: unknown, type: T, name: string): Given<T> | Given<T>[] | undefined {
  if (val === undefined || val === null) return undefined;
  if ([val].flat().every((v) => typeof v === type)) return val as Given<T> | Given<T>[];
  throw new Error(`${name} must be a ${type}, or an array of them`);
}

type Given<T extends "string" | "number"> = T extends "string" ? string : number;

/** Which option a select step chooses. */
function optionChoice(s: Record<string, unknown>, i: number): OptionChoice {
  const choice = {
    label: oneOrSeveral(s.label, "string", `steps[${i}].label`),
    value: oneOrSeveral(s.value, "string", `steps[${i}].value`),
    index: oneOrSeveral(s.index, "number", `steps[${i}].index`),
  };
  if (Object.values(choice).filter((by) => by !== undefined).length !== 1) {
    throw new Error(`steps[${i}] is a select step: give one of label, value and index, to say which option to choose.`);
  }
  return choice;
}

function tabNumber(s: Record<string, unknown>, i: number): number | undefined {
  if (s.index === undefined && s.do !== "switch") return undefined;
  if (typeof s.index === "number" && Number.isInteger(s.index) && s.index >= 0) return s.index;
  throw new Error(`steps[${i}].index must be the number of a tab, from 0`);
}

/** How a step, or one end of a drag, names its element. That it does so in one way is checked with the whole list ({@link checkTargets}). */
function target(s: Record<string, unknown>, at: string): PossibleTarget {
  // Some callers fill in every field: an empty one says nothing.
  const given = (value: unknown): boolean => value !== undefined && value !== null && value !== "";
  return {
    ...(given(s.selector) ? { selector: requireString(s.selector, `${at}.selector`) } : {}),
    ...(given(s.ref) ? { ref: requireString(s.ref, `${at}.ref`) } : {}),
    ...(given(s.find) ? { find: findBy(s.find, `${at}.find`) } : {}),
  };
}

function findBy(value: unknown, at: string): FindBy {
  const find = asObject(value);
  if (!find) throw new Error(`${at} must be an object such as {"role": "button", "name": "Save"}`);
  return { role: requireString(find.role, `${at}.role`), ...(find.name !== undefined && find.name !== null ? { name: requireString(find.name, `${at}.name`) } : {}) };
}

function dragEnd(value: unknown, at: string): DragEnd {
  const end = asObject(value);
  return end ? (target(end, at) as Exclude<DragEnd, string>) : requireString(value, at);
}

function coerceStep(s: Record<string, unknown>, i: number): ActStep {
  const on = (): ElementTarget => target(s, `steps[${i}]`) as ElementTarget;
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
        ...on(),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "fill":
      return {
        type: "fill",
        ...on(),
        value: requireString(s.value, `steps[${i}].value`),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "fill_secret":
      if (s.field !== undefined && s.field !== "password" && s.field !== "username") throw new Error(`steps[${i}].field must be "password" or "username"`);
      return {
        type: "fill_secret",
        ...on(),
        secret: requireString(s.secret, `steps[${i}].secret`),
        field: s.field ?? "password",
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "press":
      return {
        type: "press",
        key: requireString(s.key, `steps[${i}].key`),
        ...target(s, `steps[${i}]`),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "hover":
      return {
        type: "hover",
        ...on(),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "select":
      return {
        type: "select",
        ...on(),
        ...optionChoice(s, i),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "upload": {
      const { files } = s;
      if (!Array.isArray(files) || !files.every((f): f is string => typeof f === "string")) {
        throw new Error(`steps[${i}].files must be an array of file paths`);
      }
      return {
        type: "upload",
        ...on(),
        files,
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    }
    case "drag":
      return {
        type: "drag",
        from: dragEnd(s.from, `steps[${i}].from`),
        to: dragEnd(s.to, `steps[${i}].to`),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "tab":
      if (s.do !== "list" && s.do !== "switch" && s.do !== "close") {
        throw new Error(`steps[${i}].do must be "list", "switch" or "close"`);
      }
      return {
        type: "tab",
        do: s.do,
        index: tabNumber(s, i),
        timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined,
      };
    case "back":
      return { type: "back", timeout_ms: typeof s.timeout_ms === "number" ? s.timeout_ms : undefined };
    case "offline":
      return { type: "offline", offline: typeof s.offline === "boolean" ? s.offline : undefined };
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
        ...target(s, `steps[${i}]`),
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

/** Where to save the steps as a test. `url` is what the call opens; undefined when it goes on with an open page. */
function saveTestArg(args: Record<string, unknown>, url: string | undefined): SaveTest | undefined {
  if (args.save_test === undefined || args.save_test === null) return undefined;
  const { file, name, overwrite } = asObject(args.save_test) ?? {};
  return {
    file: requireString(file, "save_test.file"),
    ...(name !== undefined && name !== null ? { name: requireString(name, "save_test.name") } : {}),
    overwrite: overwrite === true,
    beginsWithStep: url === undefined,
  };
}

async function handler(args: Record<string, unknown>): Promise<ToolResult<ToolContent>> {
  const url = await urlArg(args);
  const steps = coerceSteps(args.steps);
  checkTargets(steps, { inSession: sessionArg(args) !== undefined });
  const simulated = simulationArgs(args);
  // What a step may not open or send is refused before anything has run.
  const { assertSafeUrlResolved } = await import("../../core/url-guard.js");
  for (const step of steps) {
    if (step.type === "goto") await assertSafeUrlResolved(step.url);
    if (step.type === "upload") checkUploads(step.files);
  }
  if (sessionArg(args) !== undefined) refuseStagehand(steps, args.engine);
  const saveTest = saveTestArg(args, url);
  if (saveTest) checkSaveTest(saveTest, steps);

  const opts: Omit<ActOptions, "url"> = {
    steps,
    saveTest,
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

  const { result, notices } = await runInPlace("act", args, url, (place) => act({ ...opts, ...simulated, ...place }));
  const image = await inlineImage(result, wantedPart(args.inline_image, args.image_part));
  const reply = pageReply(image.result, diagnosticsMode(args.diagnostics));
  const text = stampedTextResult("ActResult", ActResultSchema, reply.result);
  const stamped = withNotice(withInlineImage(text, image.blocks), reply.notice);
  const tested = withNotice(stamped, savedTestText(result, { inSession: sessionArg(args) !== undefined }));
  const said = withNotice(tested, simulationNotice(result, args));
  return withNotices(withNotice(said, pageNotice(result)), notices);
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
    "Execute a sequence of actions on a URL: click, fill, choose in a list, upload, drag, go back, switch tabs, wait, screenshot and more, plus AI steps `act` (Stagehand natural language) and `note` (one vision call). Returns per-step status, final DOM summary, console errors, and a final screenshot. Engine auto-selects: Stagehand only if any step.type='act'. The `act` and `note` steps need ANTHROPIC_API_KEY; the other steps need no key. Each call opens a new browser, so cookies, logins and page state are not kept between calls, unless it names a `session`.",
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
