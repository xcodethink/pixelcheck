/**
 * Arguments of an `act` call that cannot be carried out are refused before
 * the browser is opened, with the step they are in and what to give instead;
 * the others reach the call as they were given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const ran = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock("../src/core/primitives/act.js", async (original) => ({
  ...(await original<object>()),
  act: vi.fn(async (opts: Record<string, unknown>) => {
    ran.calls.push(opts);
    return { status: "ok", url_final: "http://8.8.8.8/", steps: [], screenshots: [] };
  }),
}));

import { MAX_ACT_STEPS } from "../src/mcp/tools/act.js";
import { actTool } from "../src/mcp/tools/act.js";

const url = "http://8.8.8.8/";
const run = (args: Record<string, unknown>) => actTool.handler({ url, ...args });
const step = (fields: Record<string, unknown>): Record<string, unknown> => ({ steps: [{ type: "back" }, fields] });

beforeEach(() => {
  ran.calls = [];
});

describe("steps that cannot be carried out", () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["a single step instead of a list", { steps: { type: "back" } }, "steps must be an array"],
    ["more than one call runs", { steps: Array.from({ length: MAX_ACT_STEPS + 1 }, () => ({ type: "back" })) }, `one act call runs at most ${MAX_ACT_STEPS}. Split the sequence`],
    ["a step in words", { steps: [{ type: "back" }, "click Save"] }, "steps[1] must be an object"],
    ["a step without a type", step({ selector: "#a" }), "steps[1].type must be a string"],
    ["a step there is none of", step({ type: "swipe" }), "steps[1].type unknown: swipe"],
    ["text for a prompt that is not accepted", step({ type: "click", selector: "#a", prompt_text: "Ada" }), 'steps[1].prompt_text is entered only in a prompt that is accepted: add on_dialog: "accept"'],
    ["a select step that chooses nothing", step({ type: "select", selector: "#a" }), "steps[1] is a select step: give one of label, value and index"],
    ["a select step that chooses in two ways", step({ type: "select", selector: "#a", label: "Red", index: 1 }), "steps[1] is a select step: give one of label, value and index"],
    ["an option that is no text", step({ type: "select", selector: "#a", label: ["Red", 2] }), "steps[1].label must be a string, or an array of them"],
    ["a tab step that does nothing", step({ type: "tab" }), 'steps[1].do must be "list", "switch" or "close"'],
    ["a switch to no tab", step({ type: "tab", do: "switch" }), "steps[1].index must be the number of a tab, from 0"],
    ["a switch to half a tab", step({ type: "tab", do: "switch", index: 1.5 }), "steps[1].index must be the number of a tab, from 0"],
    ["one file instead of a list", step({ type: "upload", selector: "#a", files: "a.png" }), "steps[1].files must be an array of file paths"],
    ["a fill without a text", step({ type: "fill", selector: "#a" }), "`steps[1].value` is required (a string)"],
    ["a wait without a time", step({ type: "wait" }), "steps[1].ms must be a number"],
    ["an element found by words alone", step({ type: "click", find: "Save" }), 'steps[1].find must be an object such as {"role": "button", "name": "Save"}'],
    ["an element found by no role", step({ type: "click", find: { name: "Save" } }), "steps[1].find.role"],
    ["a test to save without a file", { ...step({ type: "click", selector: "#a" }), save_test: "tests/a.spec.ts" }, "save_test.file"],
  ];
  it.each(cases)("%s: refused, and nothing is opened", async (_, args, message) => {
    await expect(run(args)).rejects.toThrow(message);
    expect(ran.calls).toEqual([]);
  });

  it("refuses a private address in a later step before the first one runs", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
    try {
      await expect(run(step({ type: "goto", url: "http://10.0.0.1/admin" }))).rejects.toThrow(/private/i);
      expect(ran.calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("what a call asks for", () => {
  const steps = [{ type: "back" }];

  it("can be that a field is emptied", async () => {
    await run(step({ type: "fill", selector: "#a", value: "" }));
    expect(ran.calls[0]!.steps).toEqual([{ type: "back" }, { type: "fill", selector: "#a", value: "" }]);
  });

  it("reaches the browser as given", async () => {
    await run({ steps, wait_for: "domcontentloaded", full_page: false, include_dom: false, include_console: true, timeout_ms: 5_000, stop_on_error: false, engine: "playwright" });
    expect(ran.calls[0]).toMatchObject({
      waitFor: "domcontentloaded",
      fullPage: false,
      includeDom: false,
      includeConsole: true,
      timeoutMs: 5_000,
      stopOnError: false,
      engine: "playwright",
    });
  });

  it("is left to the defaults when it is no value for the argument", async () => {
    await run({ steps, wait_for: "", full_page: "false", timeout_ms: "5000", stop_on_error: "no", engine: "webdriver", save_test: null });
    const { waitFor, fullPage, timeoutMs, stopOnError, engine, saveTest } = ran.calls[0]!;
    expect([waitFor, fullPage, timeoutMs, stopOnError, engine, saveTest]).toEqual(Array(6).fill(undefined));
  });

  it("answers a dialog, chooses several options and goes to a tab as the steps say", async () => {
    await run({
      steps: [
        { type: "click", selector: "#a", on_dialog: "accept", prompt_text: "Ada" },
        { type: "select", selector: "#b", label: ["Red", "Blue"] },
        { type: "tab", do: "switch", index: 1 },
        { type: "tab", do: "list" },
      ],
    });
    expect(ran.calls[0]!.steps).toMatchObject([
      { on_dialog: "accept", prompt_text: "Ada" },
      { label: ["Red", "Blue"] },
      { do: "switch", index: 1 },
      { do: "list", index: undefined },
    ]);
  });

  it("saves the steps as a test under the name the call gives", async () => {
    await run({ steps: [{ type: "click", selector: "#a" }], save_test: { file: "e2e/a.spec.ts", name: "opens a", overwrite: true } });
    await run({ steps: [{ type: "click", selector: "#a" }], save_test: { file: "e2e/a.spec.ts" } });
    expect(ran.calls.map((c) => c.saveTest)).toEqual([
      { file: "e2e/a.spec.ts", name: "opens a", overwrite: true, beginsWithStep: false },
      { file: "e2e/a.spec.ts", overwrite: false, beginsWithStep: false },
    ]);
  });
});
