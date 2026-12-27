/**
 * How a step of `act` names the element it works on: by selector, by role
 * and name (`find`), or by the number `see` gave it (`ref`). What the real
 * page makes of them is in tests/integration/act-targets.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({ steps: [] as unknown[] }));
vi.mock("../src/core/primitives/act.js", () => ({
  act: vi.fn(async (opts: { steps: unknown[] }) => {
    captured.steps = opts.steps;
    return { status: "ok", url_final: "http://8.8.8.8/", steps: [] };
  }),
}));

import { described, inOwnWords } from "../src/core/caller-audit/recorder.js";
import { playwrightTest, type RecordedRun, type StepFacts } from "../src/core/codegen/playwright-test.js";
import { coveredBy, describeError } from "../src/core/error-text.js";
import { checkTargets } from "../src/core/refs/target.js";
import { callTimeLimit } from "../src/mcp/call-time-limit.js";
import { markPageText } from "../src/mcp/page-text.js";
import { actTool } from "../src/mcp/tools/act.js";
import { syntaxErrors } from "./helpers/run-generated-test.js";

const SAVE = { role: "button", name: "Save" };

describe("the steps a call may give", () => {
  const refused = (step: object, inSession = true): string => {
    try {
      checkTargets([{ type: "click", ...step }], { inSession });
      return "";
    } catch (err) {
      return (err as Error).message;
    }
  };

  it("takes one way to name an element, and says so when there is none or two", () => {
    for (const step of [{ selector: "#a" }, { ref: "e8" }, { find: SAVE }, { type: "press", key: "Enter" }, { type: "scroll", delta_y: 9 }, { type: "wait", ms: 1 }]) {
      expect(refused(step)).toBe("");
    }
    expect(refused({ type: "drag", from: "#a", to: { find: SAVE } })).toBe("");
    expect(refused({})).toBe("steps[0] (click) does not say which element: give one of selector, ref and find.");
    expect(refused({ selector: "#a", find: SAVE })).toBe("steps[0] (click) names its element in two ways. Give one of selector, ref and find.");
    expect(refused({ type: "fill_secret", secret: "shop" })).toContain("(fill_secret) does not say which element");
    expect(refused({ type: "press", key: "x", ref: "e8", find: SAVE })).toContain("(press) names its element in two ways");
    expect(refused({ type: "drag", from: "#a" })).toContain("steps[0].to does not say which element");
    expect(refused({ type: "drag", from: { ref: "e1", find: SAVE }, to: "#a" })).toContain("steps[0].from names its element in two ways");
  });

  it("takes a number only in a session", () => {
    expect(refused({ ref: "e8" }, false)).toContain("steps[0] (click) has a ref, a number that only holds in a session");
    expect(refused({ type: "drag", from: "#a", to: { ref: "e8" } }, false)).toContain("steps[0].to has a ref");
    expect(refused({ find: SAVE }, false)).toBe("");
  });

  it("reads them from the arguments of the tool, where an empty field says nothing", async () => {
    const run = async (...steps: object[]): Promise<unknown[] | string> => {
      captured.steps = [];
      return actTool.handler({ url: "http://8.8.8.8/", steps }).then(() => captured.steps, String);
    };
    expect(await run({ type: "click", find: { ...SAVE, extra: 1 }, selector: "", ref: null })).toEqual([{ type: "click", find: SAVE }]);
    expect(await run({ type: "drag", from: { find: SAVE }, to: "#b" })).toEqual([{ type: "drag", from: { find: SAVE }, to: "#b" }]);
    expect(await run({ type: "press", key: "Enter", selector: "" })).toEqual([{ type: "press", key: "Enter" }]);
    expect(await run({ type: "click", find: "Save" })).toContain('steps[0].find must be an object such as {"role": "button", "name": "Save"}');
    expect(await run({ type: "click", find: { name: "Save" } })).toContain("`steps[0].find.role` is required");
    expect(await run({ type: "click", ref: "e8" })).toContain("only holds in a session");
  });

  it("refuses a number given as a selector at once, and says where it goes", async () => {
    const run = async (step: object): Promise<string> => {
      captured.steps = [];
      return actTool.handler({ url: "http://8.8.8.8/", steps: [step] }).then(() => "taken", String);
    };
    expect(await run({ type: "click", selector: "e5" })).toContain('steps[0].selector is e5, the number of an element in a list, not a CSS selector: give "ref": "e5" in its place.');
    expect(await run({ type: "fill", selector: "f1e5", value: "x" })).toContain('give "ref": "f1e5" in its place');
    expect(await run({ type: "drag", from: "e5", to: "#b" })).toContain('steps[0].from is e5, the number of an element in a list, not a CSS selector: give {"ref": "e5"} in its place.');
    expect(await run({ type: "drag", from: "#a", to: { selector: "e5" } })).toContain('steps[0].to.selector is e5');
    for (const selector of ["#e5", ".e5", "em", "e5 > a", "e5-card", "text=e5"]) expect(await run({ type: "click", selector }), selector).toBe("taken");
  });

  it("gives a call the time its steps may look for an element", () => {
    const wait = (...steps: object[]): number => callTimeLimit(actTool, { url: "http://8.8.8.8/", steps })!.pageWaitMs - 30_000;
    expect(wait({ type: "click", selector: "#a" })).toBe(30_000);
    expect(wait({ type: "click", find: SAVE })).toBe(35_000);
    expect(wait({ type: "click", find: SAVE, timeout_ms: 8_000 })).toBe(16_000);
    expect(wait({ type: "drag", from: { find: SAVE }, to: { find: SAVE } })).toBe(40_000);
    expect(wait({ type: "drag", from: { ref: "e1" }, to: "#a" })).toBe(30_000);
  });
});

describe("what lies over an element", () => {
  const log = (...lines: string[]): Error => new Error(["page.click: Timeout 700ms exceeded.", "Call log:", ...lines].join("\n"));
  const COVERED = ["  - waiting for locator('#go')", "    - attempting click action", '      - <div class="cookie">…</div> intercepts pointer events'];

  it("is told only for an action that did not happen because of it", () => {
    expect(coveredBy(log(...COVERED))).toBe('<div class="cookie">…</div>');
    expect(coveredBy(log(...COVERED, "    - retrying click action", "      - performing click action"))).toBeUndefined();
    expect(coveredBy(log("  - waiting for locator('#go')"))).toBeUndefined();
    expect(coveredBy(new Error("Call log:\n - <p> intercepts pointer events"))).toBeUndefined();
    expect(describeError(log(...COVERED), { action: "click", selector: "[e8]" })).toMatch(/^Click on \[e8\] did not happen: <div class="cookie">…<\/div> is covering it\./);
  });
});

describe("the record of a call", () => {
  it("calls an element what the page calls it, and in a reply only by its number", () => {
    const click = described({ type: "click", ref: "e8" }, ['button "Pay \\"now\\" [x]"']);
    expect(click).toBe('click button "Pay \\"now\\" [x]" [e8]');
    expect(inOwnWords(click)).toBe("click [e8]");
    const drag = described({ type: "drag", from: { ref: "f1e2" }, to: { find: { role: "listitem", name: "Done" } } }, ['listitem "Card"', 'listitem "Done"']);
    expect(drag).toBe('drag listitem "Card" [f1e2] to listitem "Done"');
    expect(inOwnWords(drag)).toBe('drag [f1e2] to listitem "Done"');
    expect(inOwnWords(described({ type: "click", ref: "e8" }, ["clickable"]))).toBe("click [e8]");
    expect(described({ type: "press", key: "Enter", ref: "e8" })).toBe("press Enter in [e8]");
    expect(described({ type: "click", find: { role: "button" } })).toBe("click button");
    expect(described({ type: "click", selector: "#a" })).toBe("click #a");
  });

  it("fences the controls a failed step lists", () => {
    const marked = markPageText({ url_final: "https://a.example/", title: "", steps: [{ type: "click", output: { controls: ['[e8] button "Pay"'] } }] });
    expect(marked.steps[0]!.output.controls[0]).toMatch(/^<<<UNTRUSTED:/);
  });
});

describe("the test a call is saved as", () => {
  const written = (steps: object[], seen: Array<Partial<StepFacts>>) =>
    playwrightTest({
      name: "it works",
      url: "http://localhost:3000/",
      steps: steps as RecordedRun["steps"],
      facts: seen.map((s) => ({ matched: [1, 1], field: { sensitive: false, names: [] }, tab: 0, opened: [], next: 0, ...s })),
      rules: [],
      project: "/project",
      projectSecrets: [],
      end: { url: "http://localhost:3000/", headings: [] },
      durationMs: 1,
    });
  const code = 'getByRole("button", { name: "Save" })';
  const click = { type: "click", selector: "aria-ref=e8" };

  it("finds the element as it was found, without its number", () => {
    const { code: text, fixme } = written([click], [{ found: [{ ...SAVE, code }] }]);
    expect(text).toContain(`  await page.${code}.click();\n`);
    expect(text).not.toContain("aria-ref");
    expect(fixme).toEqual([]);
    const drag = written([{ type: "drag", from: "#a", to: "aria-ref=e8" }], [{ found: [undefined, { ...SAVE, code }] }]);
    expect(drag.code).toContain(`await page.locator("#a").dragTo(page.${code}, { steps: 10 });`);
  });

  it("is left to finish when nothing finds the element, or what does holds a secret of the run", () => {
    const fill = { type: "fill", selector: "#password", value: "hunter2-secret" };
    const typed = { field: { sensitive: true, names: ["password"] } };
    for (const given of [null, 'getByRole("button", { name: "Copy hunter2-secret" })']) {
      const { code: text, fixme } = written([fill, click], [typed, { found: [{ role: "button", name: "x", code: given }] }]);
      expect(fixme).toEqual(["steps[1] worked on a button that no code could be written for: name it."]);
      expect(text).toContain('await page.locator("TODO").click();');
      expect(text).not.toContain("hunter2");
      expect(syntaxErrors(text)).toEqual([]);
    }
  });

  it("names the variable of a password after its field, and ticks a hidden box with a key", () => {
    const field = { role: "textbox", name: "Your password", code: 'getByLabel("Your password")' };
    const typed = written([{ type: "fill", selector: "aria-ref=e4", value: "hunter2-secret" }], [{ field: { sensitive: true, names: [] }, found: [field] }]);
    expect(typed.env).toEqual([{ name: "TEST_YOUR_PASSWORD", value: 'what steps[0] types into textbox "Your password"' }]);
    const box = 'getByRole("checkbox", { name: "I agree" })';
    const tick = written([click], [{ onLabel: true, found: [{ role: "checkbox", name: "I agree", code: box }] }]);
    expect(tick.code).toContain(`await page.${box}.press("Space");`);
  });
});
