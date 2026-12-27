/**
 * When a finished `act` call becomes a test, and what the reply says.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkSaveTest, savedTestText, saveTest, type FinishedRun } from "../src/core/codegen/save-test.js";
import type { SelectorStep } from "../src/core/primitives/act.js";

let project: string;

beforeEach(() => {
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-save-")));
  vi.spyOn(process, "cwd").mockReturnValue(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(project, { recursive: true, force: true });
});

const fill = (value: string): SelectorStep => ({ type: "fill", selector: "#a", value });

function finished(steps: SelectorStep[], over: Partial<FinishedRun> = {}): FinishedRun {
  return {
    url: "http://localhost:3000/a",
    steps,
    facts: steps.map(() => ({ matched: [1], field: { sensitive: false, names: [] }, tab: 0, opened: [], next: 0 })),
    rules: [],
    durationMs: 1_000,
    results: steps.map((s, index) => ({ index, type: s.type, status: "ok" })),
    end: { url: "http://localhost:3000/b", headings: [{ name: "B" }] },
    ...over,
  };
}

const target = { file: "tests/a.spec.ts" };
const written = (): string[] => fs.readdirSync(project, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));

describe("a test is written", () => {
  it("under the name of its file when the call gives none", () => {
    expect(saveTest(target, finished([]))).toEqual({ saved: true, file: "tests/a.spec.ts" });
    expect(fs.readFileSync(path.join(project, "tests/a.spec.ts"), "utf-8")).toContain('test("a", ');
  });

  it("from its first step when the page was open before", () => {
    saveTest({ ...target, beginsWithStep: true }, finished([{ type: "goto", url: "http://localhost:3000/c" }]));
    const code = fs.readFileSync(path.join(project, "tests/a.spec.ts"), "utf-8");
    expect(code).not.toContain("localhost:3000/a");
    expect(code).toContain("localhost:3000/c");
  });

  it("with the browser the steps ran in when that was another one", () => {
    expect(saveTest(target, finished([], { browser: "Firefox" })).notes).toEqual([
      "The steps ran in Firefox; the test runs in the browsers of the project's Playwright config.",
    ]);
  });
});

describe("no test is written", () => {
  const cases: Array<[string, Partial<FinishedRun>, RegExp]> = [
    ["after a failed step", { results: [{ index: 0, type: "click", status: "ok" }, { index: 1, type: "fill", status: "error" }] }, /steps\[1\] \(fill\) did not work/],
    ["when nobody knows whether a step took effect", { results: [{ index: 0, type: "click", status: "error", error_code: "timeout_maybe_applied" }] }, /may or may not have worked/],
    ["after a skipped step", { results: [{ index: 0, type: "click", status: "skipped" }] }, /steps\[0\]/],
    ["when the call did not get to its end", { end: undefined }, /did not succeed/],
    ["of a CAPTCHA", { problem: { kind: "captcha", evidence: ["x"] } }, /CAPTCHA/],
    ["of a page that did not load", { problem: { kind: "not_loaded", evidence: ["x"] } }, /one that did not load/],
    ["of a refusal", { problem: { kind: "blocked", evidence: ["x"] } }, /refusal/],
  ];
  it.each(cases)("%s", (_name, over, reason) => {
    const result = saveTest(target, finished([], over));
    expect(result).toMatchObject({ saved: false, file: "tests/a.spec.ts" });
    expect(result.reason).toMatch(reason);
    expect(written()).toEqual([]);
  });

  it("with a secret of the project's .env in it", () => {
    fs.writeFileSync(path.join(project, ".env.test"), "SHOP_API_TOKEN=example-from-env-0001\n");
    const result = saveTest({ ...target, name: "uses example-from-env-0001" }, finished([]));
    expect(result.reason).toMatch(/secret/);
    expect(result.reason).not.toContain("example-from-env");
    expect(written()).toEqual([]);
  });

  it("when the file appeared meanwhile, or cannot be written", () => {
    fs.mkdirSync(path.join(project, "tests"));
    fs.writeFileSync(path.join(project, "tests/a.spec.ts"), "mine");
    expect(saveTest(target, finished([])).reason).toMatch(/already there/);
    // No system takes a name this long; a folder's permissions would not stop Windows.
    expect(saveTest({ file: `e2e/${"a".repeat(300)}.spec.ts` }, finished([])).reason).toMatch(/could not be written \(E[A-Z]+\)/);
    expect(fs.readFileSync(path.join(project, "tests/a.spec.ts"), "utf-8")).toBe("mine");
  });
});

describe("before anything runs", () => {
  it("a call that goes on with an open page is refused unless it begins with a goto", () => {
    const open = { ...target, beginsWithStep: true };
    for (const steps of [[], [fill("x")], [fill("x"), { type: "goto", url: "http://x.test/" }]] as SelectorStep[][]) {
      expect(() => checkSaveTest(open, steps)).toThrow(/whole flow again/);
    }
    expect(() => checkSaveTest(open, [{ type: "goto", url: "http://x.test/" }])).not.toThrow();
    expect(() => checkSaveTest(target, [fill("x")])).not.toThrow();
  });

  it("a name has to be one", () => {
    expect(() => checkSaveTest({ ...target, name: "  " }, [])).toThrow(/name/);
    expect(() => checkSaveTest({ ...target, name: "x".repeat(201) }, [])).toThrow(/name/);
  });
});

describe("the reply", () => {
  it("says nothing without save_test", () => {
    expect(savedTestText({}, { inSession: true })).toBeNull();
  });

  it("names the file, what to set and what to finish", () => {
    const text = savedTestText(
      { saved_test: { saved: true, file: "a.spec.ts", env: [{ name: "TEST_PASSWORD", value: 'what steps[1] types into "#pw"' }], fixme: ["steps[0] did in plain words, which no code repeats."], notes: ["A note."] } },
      { inSession: true },
    )!;
    for (const part of ["a.spec.ts", "- TEST_PASSWORD: what steps[1]", "test.fixme", "- steps[0]", "A note.", "empty browser"]) expect(text).toContain(part);
    expect(savedTestText({ saved_test: { saved: true, file: "a.spec.ts" } }, { inSession: false })).not.toContain("empty browser");
  });

  it("gives the reason when there is no file", () => {
    expect(savedTestText({ saved_test: { saved: false, file: "a.spec.ts", reason: "Because." } }, { inSession: false })).toBe("The test was not saved: Because.");
  });
});
