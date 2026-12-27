/**
 * How far a test run is, while it runs: what the reporter inside Playwright
 * writes, what is read from it, and what a job stores of it. That a real
 * Playwright calls the reporter is tested in tests/integration/jobs.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { reportProgress } from "../../src/core/jobs/progress.js";
import { Jobs } from "../../src/core/jobs/runner.js";
import { followProgress, readListed, type TestProgress } from "../../src/core/test-runner/progress.js";
import ProgressReporter, { PROGRESS_FILE_VARIABLE } from "../../src/core/test-runner/progress-reporter.js";
import { secretMask } from "../../src/core/test-runner/secret-values.js";
import { progressReport } from "../../src/mcp/tools/run-tests.js";
import { findSecret, PASSWORD } from "../helpers/find-secret.js";

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-progress-"));
  file = path.join(dir, "progress.jsonl");
  vi.stubEnv(PROGRESS_FILE_VARIABLE, file);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

type Outcome = "expected" | "unexpected" | "flaky" | "skipped";
const test = (title: string, outcome: Outcome, { retries = 0, project = "chromium" } = {}) => ({
  retries,
  location: { file: path.join(dir, "tests", "e2e", "cart.spec.ts"), line: 7 },
  titlePath: () => ["", project, "cart.spec.ts", "the cart", title],
  outcome: () => outcome,
});

/** A run of `total` tests in as many projects, as Playwright reports it. */
function run(total: number, projects = 1): ProgressReporter {
  const reporter = new ProgressReporter();
  reporter.onBegin({ projects: Array(projects).fill({}) }, { allTests: () => Array(total).fill({}) });
  return reporter;
}

/** What is known once everything written so far has been read. */
function readAll(): TestProgress | undefined {
  let last: TestProgress | undefined;
  followProgress(file, dir, (progress) => (last = progress))();
  return last;
}

describe("the progress of a run", () => {
  it("counts each test once it has its outcome, and has where and why one failed", () => {
    const reporter = run(5);
    reporter.onTestEnd(test("adds", "expected"), { retry: 0, status: "passed" });
    reporter.onTestEnd(test("later", "skipped"), { retry: 0, status: "skipped" });
    reporter.onTestEnd(test("pays", "unexpected"), { retry: 0, status: "failed", error: { message: "\u001b[31mError: no button\u001b[39m\n    at pay (cart.spec.ts:9:3)" } });
    reporter.onTestEnd(test("hangs", "unexpected"), { retry: 0, status: "timedOut" });
    expect(readAll()).toEqual({
      total: 5,
      passed: 1,
      failed: 2,
      flaky: 0,
      skipped: 1,
      failures: [
        { file: "tests/e2e/cart.spec.ts", line: 7, title: "the cart › pays", error: expect.stringMatching(/^Error: no button/) },
        { file: "tests/e2e/cart.spec.ts", line: 7, title: "the cart › hangs", error: "Playwright gave no reason." },
      ],
    });
    expect(fs.existsSync(file)).toBe(false);
  });

  it("does not count an attempt that is made again", () => {
    const reporter = run(2);
    reporter.onTestEnd(test("a", "unexpected", { retries: 1 }), { retry: 0, status: "failed", error: { message: "Error: x" } });
    reporter.onTestEnd(test("a", "flaky", { retries: 1 }), { retry: 1, status: "passed" });
    reporter.onTestEnd(test("b", "unexpected", { retries: 1 }), { retry: 0, status: "failed" });
    reporter.onTestEnd(test("b", "unexpected", { retries: 1 }), { retry: 1, status: "failed", error: { message: "Error: y" } });
    expect(readAll()).toMatchObject({ flaky: 1, failed: 1, passed: 0, failures: [{ title: "the cart › b", error: "Error: y" }] });
  });

  it("does not count a test that was stopped with the run", () => {
    const reporter = run(2);
    reporter.onTestEnd(test("a", "expected"), { retry: 0, status: "passed" });
    // What Playwright says of one it stopped.
    reporter.onTestEnd(test("b", "skipped"), { retry: 0, status: "interrupted" });
    expect(readAll()).toMatchObject({ total: 2, passed: 1, failed: 0, skipped: 0 });
  });

  it("names the browser of a failure when there are several", () => {
    run(2, 2).onTestEnd(test("pays", "unexpected", { project: "firefox" }), { retry: 0, status: "failed" });
    expect(readAll()!.failures[0]!.title).toBe("[firefox] the cart › pays");
  });

  it("begins with the projects of the configuration, each with its browser", () => {
    const projects = [
      { name: "desk", use: { browserName: "firefox", defaultBrowserType: "chromium" } },
      { name: "phone", use: { defaultBrowserType: "webkit" } },
      { name: "", use: {} },
    ];
    new ProgressReporter().onBegin({ projects }, { allTests: () => [] });
    expect(readListed(file)?.projects).toEqual([
      { name: "desk", browser: "firefox" },
      { name: "phone", browser: "webkit" },
      { name: "", browser: "chromium" },
    ]);
    expect(readListed(path.join(dir, "none"))).toBeNull();
    fs.writeFileSync(file, "not ours\n");
    expect(readListed(file)).toBeNull();
  });

  it("keeps the first ten failures and counts the rest", () => {
    const reporter = run(40);
    for (let i = 0; i < 25; i++) reporter.onTestEnd(test(`t${i}`, "unexpected"), { retry: 0, status: "failed" });
    const progress = readAll()!;
    expect(progress.failed).toBe(25);
    expect(progress.failures.map((f) => f.title.slice(-2))).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"]);
  });

  it("is told while the tests run, once for each look that finds more", async () => {
    const seen: number[] = [];
    const stop = followProgress(file, dir, (progress) => seen.push(progress.passed));
    const reporter = run(2);
    reporter.onTestEnd(test("a", "expected"), { retry: 0, status: "passed" });
    // Half a line, as when the look comes in the middle of a write.
    fs.appendFileSync(file, '{"outcome":"expected",');
    await vi.waitFor(() => expect(seen).toEqual([1]), { timeout: 5_000 });
    fs.appendFileSync(file, '"project":"","file":"x","line":1,"titles":[],"error":null}\nnot ours\n');
    stop();
    expect(seen).toEqual([1, 2]);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(seen).toEqual([1, 2]);
  });

  it("is nothing when no reporter wrote", () => {
    expect(readAll()).toBeUndefined();
    vi.stubEnv(PROGRESS_FILE_VARIABLE, undefined);
    run(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("does not fail the tests when it cannot be written, and prints nothing", () => {
    vi.stubEnv(PROGRESS_FILE_VARIABLE, path.join(dir, "missing", "x"));
    expect(() => run(1)).not.toThrow();
    expect(new ProgressReporter().printsToStdio()).toBe(false);
  });
});

it("is stored without the project's secrets, in any spelling, and fenced", async () => {
  const shown = [PASSWORD, encodeURIComponent(PASSWORD), JSON.stringify(PASSWORD), Buffer.from(`anna:${PASSWORD}`).toString("base64")].join(" ");
  run(3).onTestEnd(test(`signs in as ${shown}`, "unexpected"), { retry: 0, status: "failed", error: { message: `Error: the page shows ${shown}` } });
  const progress = readAll()!;
  const home = path.join(dir, "home");
  vi.stubEnv("PIXELCHECK_HOME", home);

  const job = new Jobs().begin("run_tests");
  let finish!: () => void;
  const running = job.run(async () => {
    reportProgress(progressReport(progress, secretMask([PASSWORD])));
    await new Promise<void>((resolve) => (finish = resolve));
    return { content: [] };
  });
  job.keep();
  const { record } = job.view();
  expect(record).toMatchObject({ done: 1, total: 3, doing: "running the tests", partial: { passed: 0, failed: 1 } });
  const [failure] = (record.partial as unknown as TestProgress).failures;
  expect(failure!.title).toContain("signs in as [REDACTED]");
  expect(failure!.error).toMatch(/^<<<UNTRUSTED:([0-9a-f]{8}) from [^>]+>>>Error: the page shows \[REDACTED\][\s\S]*<<<END:\1>>>$/);
  expect(findSecret(PASSWORD, { record: JSON.stringify(record) }, home)).toEqual([]);
  finish();
  await running;
});
