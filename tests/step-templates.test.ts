/**
 * Templates in a scenario step, for every step type and every field that
 * holds a text: they are filled, except in a step an agent wrote, and what
 * a model reads, a file name, an error, an output or the log does not have
 * the value of a secret.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { critic, computerUse, waitForMessage } = vi.hoisted(() => ({ critic: vi.fn(), computerUse: vi.fn(), waitForMessage: vi.fn() }));
vi.mock("../src/core/critic.js", async (original) => ({ ...(await original<object>()), runCritic: critic }));
vi.mock("../src/core/computer-use.js", async (original) => ({ ...(await original<object>()), runComputerUseTask: computerUse }));
vi.mock("../src/core/email.js", async (original) => ({ ...(await original<object>()), waitForMessage }));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: async () => undefined }));

import { getLogger } from "../src/core/logger.js";
import { StepSchema } from "../src/core/types.js";
import { executeStep, type StepContext } from "../src/handlers/index.js";

const PASSWORD = "tulip-9041-harbor";
const ENV_VALUE = "maple-7733-lantern";

/**
 * Who gets the text of a field. `page`: the browser or the mailbox, with the
 * values of secrets. `model`: a model, and `file`: the name of a file, both
 * with `%name%` in their place.
 */
type Reader = "page" | "model" | "file";
const FIELDS: Array<[field: string, reader: Reader, step: (text: string) => Record<string, unknown>]> = [
  ["visit.url", "page", (t) => ({ url: `https://93.184.215.14/${t}` })],
  ["act.instruction", "model", (t) => ({ instruction: t })],
  ["act.selector_hint", "page", (t) => ({ instruction: "Click Save", selector_hint: t, fallback: "fail" })],
  ["extract.instruction", "model", (t) => ({ instruction: t })],
  ["observe.instruction", "model", (t) => ({ instruction: t })],
  ["wait_for.selector", "page", (t) => ({ selector: t })],
  ["wait_for.text", "page", (t) => ({ text: t })],
  ["assert_visual.instruction", "model", (t) => ({ instruction: t })],
  ["assert_visual.dimensions", "model", (t) => ({ instruction: "Rate it", dimensions: [t] })],
  ["assert_dom.selector", "page", (t) => ({ selector: t })],
  ["assert_dom.expected", "page", (t) => ({ selector: "h1", expected: { text_contains: t } })],
  ["assert_a11y.exclude", "page", (t) => ({ exclude: [t] })],
  ["check_email.expected_subject_contains", "page", (t) => ({ expected_subject_contains: t })],
  ["check_email.expected_body_contains", "page", (t) => ({ expected_body_contains: t })],
  ["screenshot.label", "file", (t) => ({ label: t })],
  ["computer_use.task", "model", (t) => ({ task: t })],
  ["custom.inputs", "page", (t) => ({ handler: handler.href, inputs: { form: { fields: [t] } } })],
];
/** What a step has besides: names, numbers and choices, and a note. */
const NO_TEXT = ["id", "type", "description", "critical", "critical_review", "retry", "timeout", "fallback", "wait_until", "schema", "store_as", "ms", "language", "wait_seconds", "full_page", "max_iterations", "standard", "max_violations", "impact_filter", "handler"];

let dir: string;
let handler: URL;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-templates-"));
  fs.writeFileSync(path.join(dir, "own.mjs"), "export default async (step, ctx) => ctx.own(step.inputs);");
  handler = pathToFileURL(path.join(dir, "own.mjs"));
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => vi.stubEnv("PIXELCHECK_TEST_SECRET", ENV_VALUE));
afterEach(() => vi.unstubAllEnvs());

/**
 * Run a step in a world in which the page, the mail and the models know
 * `text`, and say whether the step came to it. With `broken`, everything
 * fails and quotes what it was given, as a browser does.
 */
async function run(field: string, given: Record<string, unknown>, text: string, origin: "scenario" | "model", broken = false) {
  let reached = false;
  const got = <T,>(value: unknown, reply: T): T => {
    const said = typeof value === "string" ? value : JSON.stringify(value);
    if (said.includes(text)) reached = true;
    if (broken) throw new Error(`Timeout 10 ms exceeded.\nCall log:\n  - waiting for getByText('${said}')`);
    return reply;
  };
  const locator = (what: string) => {
    const it = {
      first: () => it, isVisible: async () => true, waitFor: async () => got(what, undefined), count: async () => (field === "assert_dom.expected" ? 1 : got(what, 1)),
      textContent: async () => (broken ? "Something else" : text), click: async () => got(what, undefined), evaluate: async () => "BUTTON",
    };
    return it;
  };
  critic.mockImplementation(async (o: { instruction: string; dimensions: string[] }) => got([o.instruction, o.dimensions], { verdict: { passed: true }, scores: [], issues: [], costUsd: 0 }));
  computerUse.mockImplementation(async (o: { task: string }) => got(o.task, { finalText: "done", iterations: 1, costUsd: 0, history: [], reachedLimit: false }));
  waitForMessage.mockImplementation(async (_inbox: unknown, wanted: (m: object) => boolean) => {
    const mail = { subject: text, text };
    return !broken && wanted(mail) ? mail : null;
  });
  const ctx = {
    page: {
      url: () => "https://93.184.215.14/", goto: async (url: string) => got(decodeURI(url), undefined), waitForTimeout: async () => undefined, on: () => {}, off: () => {},
      locator, getByText: locator, evaluate: async (_code: unknown, arg: unknown) => (arg === undefined ? "" : got(arg, { violations: [], passes: [], incomplete: [] })),
    },
    stagehand: {
      act: async (o: { action: string }) => (field === "act.selector_hint" ? Promise.reject(new Error("Could not find an element")) : got(o.action, { success: true })),
      extract: async (o: { instruction: string }) => got(o.instruction, {}), observe: async (o: { instruction: string }) => got(o.instruction, []),
    },
    recorder: {
      screenshot: async (label: string) => (label.endsWith("-FAIL") ? undefined : got(label, { filepath: "x.png", sha256: "0" })), drainConsoleErrors: () => [],
      screenshotSegments: async () => ({ full: { filepath: "x.png", sha256: "0" }, thumbnail: Buffer.alloc(1), segments: [] }),
    },
    persona: { id: "p", display_name: "Kim", test_credentials: { password: PASSWORD } },
    scenario: { id: "s", steps: [], scoring_dimensions: ["completion"], start_url: "https://93.184.215.14/" },
    models: { default: "m", critic: "m", computerUse: "m" }, store: { order: "A-17" }, criticResults: [], cost: { value: 0 }, stripeSecrets: {}, diffResults: [],
    tempInbox: { address: "a@b.example" }, allowCustomHandlers: true, own: async (inputs: unknown) => ({ status: "pass", output: got(inputs, inputs) }),
  } as unknown as StepContext;
  const step = StepSchema.parse({ id: "s1", retry: 0, type: field.split(".")[0], ...given });
  const result = await executeStep(step, ctx, origin);
  // What these compare is inside the step, so it came to the text when it passed.
  if (/^(assert_dom\.expected|check_email\.)/.test(field)) reached = result.status === "pass";
  return { reached, result };
}

const which = async (field: string, step: (text: string) => Record<string, unknown>, template: string, texts: Record<string, string>, origin: "scenario" | "model" = "scenario") => {
  const reached: string[] = [];
  for (const [name, text] of Object.entries(texts)) if ((await run(field, step(template), text, origin)).reached) reached.push(name);
  return reached;
};

it("the table has every field that holds a text", () => {
  const fields = StepSchema.options.flatMap((o) => {
    const type = o.shape.type.value;
    return Object.keys(o.shape).filter((f) => !NO_TEXT.includes(f) && (f !== "selector_hint" || type === "act")).map((f) => `${type}.${f}`);
  });
  expect(FIELDS.map(([field]) => field).sort()).toEqual(fields.filter((f) => f !== "wait_for.ms").sort());
});

describe.each(FIELDS)("%s", (field, reader, step) => {
  it("has its templates filled", async () => {
    const template = "Hello ${persona.display_name}, order ${store.order}";
    const texts = { filled: "Hello Kim, order A-17", "as written": template };
    expect(await which(field, step, template, texts)).toEqual(["filled"]);
    // An agent cannot have a handler run, nor choose what is scored.
    const notTheirs = ["custom.inputs", "assert_visual.dimensions"].includes(field);
    expect(await which(field, step, template, texts, "model")).toEqual(notTheirs ? [] : ["as written"]);
  });

  it.each([
    ["${persona.test_credentials.password}", PASSWORD, "%persona.test_credentials.password%"],
    ["${env.PIXELCHECK_TEST_SECRET}", ENV_VALUE, "%PIXELCHECK_TEST_SECRET%"],
  ])(`gives the value of %s to nobody but the page (it is read by: ${reader})`, async (template, value, held) => {
    expect(await which(field, step, template, { value, held })).toEqual([reader === "page" ? "value" : "held"]);

    const log = ["info", "warn", "error"].map((level) => vi.spyOn(getLogger("retry"), level as "info"));
    try {
      const { result } = await run(field, step(template), value, "scenario", true);
      const said = JSON.stringify([result, log.flatMap((l) => l.mock.calls)]);
      expect(result.status).not.toBe("pass");
      expect(said).not.toContain(value);
      // Those two do not repeat the text at all.
      expect(said).toContain(field.startsWith("check_email") ? "Email did not arrive" : field === "act.selector_hint" ? "Could not find an element" : held);
      expect(JSON.stringify((await run(field, step(template), value, "scenario")).result)).not.toContain(value);
    } finally {
      for (const l of log) l.mockRestore();
    }
  });
});
