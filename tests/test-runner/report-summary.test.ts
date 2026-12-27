/**
 * Reading Playwright's results. A run may only be called passed when it was:
 * a cut-off file, no test at all, tests that are all skipped, or a runner
 * that ended with an error each have an answer of their own.
 */
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { parseReport, plainError, summarize } from "../../src/core/test-runner/report-summary.js";
import { resultsJson, type ReportedTest } from "./fake-project.js";

const projectDir = path.resolve("/work/shop");
const root = path.join(projectDir, "tests", "e2e");

const read = (tests: ReportedTest[], exitCode: number | null = 0, errors: string[] = []) =>
  summarize(parseReport(resultsJson(root, tests, errors))!, { projectDir, exitCode, durationMs: 1 });

const passed: ReportedTest = { title: "opens", outcome: "passed" };
const failed: ReportedTest = { title: "pays", outcome: "failed", line: 14 };
const flaky: ReportedTest = { title: "searches", outcome: "flaky" };
const skipped: ReportedTest = { title: "later", outcome: "skipped" };

describe("the status of a run", () => {
  it("is passed only when every test that ran passed", () => {
    expect(read([passed, passed, skipped])).toMatchObject({ status: "passed", passed: 2, failed: 0, flaky: 0, skipped: 1, error: null, duration_ms: 1235 });
    expect(read([passed, failed], 1)).toMatchObject({ status: "failed", passed: 1, failed: 1 });
  });

  it("names a test that passed only when run again, and does not count it as passed", () => {
    expect(read([passed, flaky])).toMatchObject({ status: "passed_with_flaky", passed: 1, flaky: 1, failed: 0 });
  });

  it("is failed when the project counts a flaky test as a failure", () => {
    const run = read([passed, flaky], 1);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("configuration counts that as a failure");
  });

  it("is no_tests when none was found, and when all are skipped", () => {
    expect(read([])).toMatchObject({ status: "no_tests", error: "No test was found." });
    expect(read([skipped, skipped])).toMatchObject({ status: "no_tests", skipped: 2, error: "All 2 tests are skipped, so nothing was checked." });
  });

  it("is failed when Playwright ended with an error although no test failed", () => {
    expect(read([passed], 1)).toMatchObject({ status: "failed", error: "No test failed, but Playwright ended with exit code 1." });
    expect(read([passed], 1, ["Error: teardown broke"])).toMatchObject({ status: "failed", detail: "Error: teardown broke" });
    expect(read([passed], null).status).toBe("failed");
  });

  it("is error when the tests could not be loaded or started", () => {
    expect(read([], 1, ["SyntaxError: a.spec.ts: Unexpected token (3:1)"])).toMatchObject({
      status: "error",
      error: "Playwright could not run the tests.",
      detail: "SyntaxError: a.spec.ts: Unexpected token (3:1)",
    });
    const noServer = read([{ title: "opens", outcome: "not run" }], 1, ["Error: Process from config.webServer was not able to start."]);
    expect(noServer).toMatchObject({ status: "error", did_not_run: 1, skipped: 0 });
  });

  it("counts tests the run ended before apart from skipped ones", () => {
    expect(read([failed, { title: "after it", outcome: "not run" }, skipped], 1)).toMatchObject({ failed: 1, skipped: 1, did_not_run: 1 });
  });

  it("is error when the browser is missing, and names the file that was looked for", () => {
    const missing = "Error: browserType.launch: Executable doesn't exist at /cache/chromium_headless_shell-1/shell\n╔═══╗\n║ npx playwright install ║\n╚═══╝";
    const run = read([{ ...failed, error: missing }, { ...failed, error: missing }], 1);
    expect(run).toMatchObject({ status: "error", error: "The browser the tests need is not installed.", missing_browser: "/cache/chromium_headless_shell-1/shell", failures: [] });
    // One test that fails for another reason did run.
    expect(read([{ ...failed, error: missing }, failed], 1).status).toBe("failed");
  });
});

describe("a results file that is not whole", () => {
  const whole = resultsJson(root, [passed, failed]);

  it("is not read as a result, wherever it is cut", () => {
    expect(parseReport(whole)).not.toBeNull();
    for (const length of [0, 1, whole.length >> 1, whole.length - 100, whole.length - 1]) {
      expect(parseReport(whole.slice(0, length)), `cut at ${length}`).toBeNull();
    }
  });

  it("is not read when tests are missing from it", () => {
    const report = JSON.parse(whole) as { suites: unknown[] };
    report.suites.pop();
    expect(parseReport(JSON.stringify(report))).toBeNull();
  });

  it("is not read when it is something else", () => {
    for (const text of ["null", "[]", '{"status":"passed"}']) expect(parseReport(text), text).toBeNull();
  });

  it("is read without the totals older versions leave out", () => {
    const report = JSON.parse(whole) as { stats?: unknown };
    delete report.stats;
    expect(parseReport(JSON.stringify(report))).not.toBeNull();
  });
});

describe("a failure", () => {
  const failure = (test: Partial<ReportedTest>) => read([{ ...failed, ...test }], 1).failures[0]!;

  it("says where it is, from the project folder", () => {
    expect(failure({ groups: ["cart", "checkout"], at: { file: path.join(root, "a.spec.ts"), line: 17 } })).toMatchObject({
      file: "tests/e2e/a.spec.ts",
      line: 17,
      title: "cart › checkout › pays",
    });
    // In a helper: the line of the test, not a line of another file.
    expect(failure({ at: { file: path.join(root, "helper.ts"), line: 99 } }).line).toBe(14);
  });

  it("before its test, such as in a hook, has the line of the test, which can be run again, and says where it is", () => {
    const at = (file: string, line: number) => failure({ error: "Error: it broke", at: { file: path.join(root, file), line } });
    expect(at("a.spec.ts", 5)).toMatchObject({ line: 14, error: "At tests/e2e/a.spec.ts:5: Error: it broke" });
    expect(at("helper.ts", 99).error).toBe("At tests/e2e/helper.ts:99: Error: it broke");
    expect(at("a.spec.ts", 17).error).toBe("Error: it broke");
  });

  it("names the browser project when there is more than one", () => {
    expect(failure({ project: "chromium" }).title).toBe("pays");
    const run = read([{ ...failed, project: "chromium" }, { ...failed, project: "firefox" }], 1);
    expect(run.failures.map((f) => f.title)).toEqual(["[chromium] pays", "[firefox] pays"]);
  });

  it("lists the trace, the screenshot and the picture of the difference", () => {
    const at = (name: string) => path.join(projectDir, "reports", "tests", "x", name);
    expect(
      failure({
        attachments: [
          { name: "home-expected.png", path: at("home-expected.png") },
          { name: "home-diff.png", path: at("home-diff.png") },
          { name: "screenshot", path: at("test-failed-1.png") },
          { name: "trace", path: at("trace.zip") },
        ],
      }),
    ).toMatchObject({
      trace: "reports/tests/x/trace.zip",
      screenshot: "reports/tests/x/test-failed-1.png",
      diff: "reports/tests/x/home-diff.png",
    });
    expect(failure({})).toMatchObject({ trace: null, screenshot: null, diff: null });
  });

  it("counts the baseline images that were written because there was none", () => {
    const run = read([{ ...failed, error: "Error: A snapshot doesn't exist at /work/shop/tests/e2e/a.spec.ts-snapshots/home.png, writing actual." }, failed], 1);
    expect(run).toMatchObject({ new_baselines: 1, failed: 2 });
  });
});

describe("plainError", () => {
  it("drops colours, the source excerpt, the stack and the call log", () => {
    const message = [
      "Error: \u001b[2mexpect(\u001b[22mlocator).toBeVisible() failed",
      "",
      "Locator:  getByRole('heading')",
      "Expected: visible",
      "Call log:",
      "  - Expect \"toBeVisible\" with timeout 5000ms",
      "  - waiting for getByRole('heading')",
      "",
      "  12 | code",
      "> 13 | await expect(heading).toBeVisible();",
      "     |                       ^",
      "    at /work/shop/a.spec.ts:13:4",
    ].join("\n");
    expect(plainError(message)).toBe("Error: expect(locator).toBeVisible() failed\nLocator:  getByRole('heading')\nExpected: visible");
  });

  it("keeps what an action waited for, and not the text it typed", () => {
    const message =
      "Error: locator.fill: Test timeout of 1000ms exceeded.\nCall log:\n  - waiting for locator('#password')\n    - locator resolved to <input>\n  - fill(\"hunter2-secret\")\n  - attempting fill action";
    const text = plainError(message);
    expect(text).toBe("Error: locator.fill: Test timeout of 1000ms exceeded.\n- waiting for locator('#password')");
  });
});
