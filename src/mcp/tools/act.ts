/**
 * `act` primitive: execute a sequence of actions on a URL.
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
import { requireString, withPersonaNotice } from "../helpers.js";
import { DESCRIBED_IN, undescribedArgs, CONTENT_ARGS, HEADLESS_ARG, VIEWER_ARGS } from "../page-args.js";
import { runInPlace, SESSION_ARGS, sessionArg, urlArg, withNotices } from "../session-call.js";
import { SIMULATION_ARGS, simulationArgs, simulationNotice } from "../simulation.js";
import { SessionArgumentError } from "../../core/session/index.js";
import type { ToolDefinition } from "../registry.js";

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
    url: { type: "string", description: "[goto] The address." },
    selector: {
      type: "string",
      description:
        "[click/fill/fill_secret/press/hover/select/upload/wait_for/scroll] CSS selector. A press without one goes to the page.",
    },
    find: {
      type: "object",
      properties: { role: { type: "string" }, name: { type: "string" } },
      required: ["role"],
      description:
        "[click/fill/fill_secret/press/hover/select/upload/scroll] Instead of selector: {role: 'button', name: 'Save'}. Fails with a list when several fit.",
    },
    ref: {
      type: "string",
      description: "[click/fill/fill_secret/press/hover/select/upload/scroll] In a `session`, instead of selector: 'e8', from see's last refs.list.",
    },
    value: {
      ...ONE_OR_SEVERAL("string"),
      description: "[fill] The text; '' clears the field. [select] The option's value.",
    },
    secret: {
      type: "string",
      description:
        "[fill_secret] The name of a password the user added with `pixelcheck secret add`. PixelCheck types it, only on its own site, and does not show it to you. Needs a `session` with a `profile`.",
    },
    field: { type: "string", enum: ["password", "username"], description: "[fill_secret] Default password." },
    key: { type: "string", description: "[press] E.g. 'Enter', 'Tab'." },
    ms: {
      type: "number",
      description: "[wait] Milliseconds.",
    },
    state: {
      type: "string",
      enum: ["visible", "attached", "hidden"],
      description: "[wait_for] Default 'visible'.",
    },
    delta_y: {
      type: "number",
      description: "[scroll] Pixels; negative is up.",
    },
    to_bottom: {
      type: "boolean",
      description: "[scroll] To the end.",
    },
    index: {
      ...ONE_OR_SEVERAL("number"),
      description: "[select] The option's place, [tab] the tab's, from 0.",
    },
    files: {
      type: "array",
      items: { type: "string" },
      maxItems: MAX_UPLOAD_FILES,
      description: "[upload] Files in the project folder.",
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
        "[select] The option's text. Give one of label, value and index; an array for several. [screenshot] File name without .png. Default 'step-<index>'.",
    },
    full_page: {
      type: "boolean",
      description: "[screenshot] false: the viewport only.",
    },
    instruction: {
      type: "string",
      description:
        "[act] E.g. 'Click Sign up'.",
    },
    goal: {
      type: "string",
      description:
        "[note] A question about the page as it is then. About $0.005.",
    },
    timeout_ms: {
      type: "number",
      description:
        "[goto/click/fill/fill_secret/press/hover/select/upload/drag/tab/back/wait_for/scroll]",
    },
    wait_for: {
      type: "string",
      description:
        "[goto] What to wait for, as in `see`. Default load.",
    },
    on_dialog: {
      type: "string",
      enum: ["accept", "dismiss"],
      description: "The answer to an alert, confirm or prompt in this step. Default dismiss.",
    },
    prompt_text: { type: "string", description: "For a prompt; needs on_dialog: 'accept'." },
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
    url: { type: "string", description: "In a `session`: leave out for the page it has open." },
    ...undescribedArgs(SESSION_ARGS),
    steps: { type: "array", description: `In order, at most ${MAX_ACT_STEPS}.`, maxItems: MAX_ACT_STEPS, items: stepShape },
    ...undescribedArgs(VIEWER_ARGS),
    headless: HEADLESS_ARG,
    timeout_ms: { type: "number", description: "For each step, unless it has its own. Default 30000." },
    wait_for: {
      type: "string",
      description:
        "For the first page, as in `see`. Only without it does the page also settle before a capture that follows a click, fill, press or act step.",
    },
    ...undescribedArgs({ ...CONTENT_ARGS, ...INLINE_IMAGE_ARGS, diagnostics: DIAGNOSTICS_ARG, ...SIMULATION_ARGS }),
    save_test: {
      type: "object",
      description:
        "When every step worked, write them to the project as a Playwright test: {file: 'tests/checkout.spec.ts', name: 'checkout'}. Secrets become environment variables. overwrite: true replaces the file.",
      properties: { file: { type: "string" }, name: { type: "string" }, overwrite: { type: "boolean" } },
      required: ["file"],
    },
    stop_on_error: { type: "boolean", description: "After a failed step, skip the rest. Default true." },
    engine: {
      type: "string",
      enum: ["playwright", "stagehand"],
      description: "By default the steps decide.",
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

/** A selector as it was given. An element's number would be looked for as a tag, for as long as the step may wait. */
function notANumber(selector: string, at: string, instead: string): string {
  if (!/^(?:f\d+)?e\d+$/.test(selector)) return selector;
  throw new Error(`${at} is ${selector}, the number of an element in a list, not a CSS selector: give ${instead} in its place.`);
}

/** How a step, one end of a drag, or see's `zoom` names its element. That a step does so in one way is checked with the whole list ({@link checkTargets}). */
export function elementIn(s: Record<string, unknown>, at: string): PossibleTarget {
  // Some callers fill in every field: an empty one says nothing.
  const given = (value: unknown): boolean => value !== undefined && value !== null && value !== "";
  return {
    ...(given(s.selector) ? { selector: notANumber(requireString(s.selector, `${at}.selector`), `${at}.selector`, `"ref": ${JSON.stringify(s.selector)}`) } : {}),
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
  return end ? (elementIn(end, at) as Exclude<DragEnd, string>) : notANumber(requireString(value, at), at, `{"ref": ${JSON.stringify(value)}}`);
}

function coerceStep(s: Record<string, unknown>, i: number): ActStep {
  const on = (): ElementTarget => elementIn(s, `steps[${i}]`) as ElementTarget;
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
        value: s.value === "" ? "" : requireString(s.value, `steps[${i}].value`),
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
        ...elementIn(s, `steps[${i}]`),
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
        ...elementIn(s, `steps[${i}]`),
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
    "Open a URL and run steps on the page, such as click, fill, upload and screenshot. Returns each step's status, then the page as `see` does. Fixed steps need no API key. Two need ANTHROPIC_API_KEY: `act`, an instruction in words, which also needs `pixelcheck install agent`, and `note`, a question to a vision model. A call keeps no cookies, logins or page state, unless it names a `session`." +
    DESCRIBED_IN("see"),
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
  // Only for its act and note steps.
  requires: { apiKeys: [], optionalApiKeys: ["ANTHROPIC_API_KEY"], browser: true },
  inputSchema,
  handler: withPersonaNotice(handler),
};
