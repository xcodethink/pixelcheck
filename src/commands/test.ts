/**
 * `pixelcheck test`: run the project's Playwright tests, or with `--init`
 * write the first one.
 *
 * Exit codes: 0 every test passed (some perhaps only when run again), 1 a
 * test failed, 2 the tests could not be run or none was found, 130 the run
 * was interrupted.
 */
import { BROWSER_NAMES, BROWSER_TITLE, checkBrowser, type BrowserName } from "../core/browser/browser-name.js";
import { CallCancelledError } from "../core/call-scope.js";
import { initTests } from "../core/test-runner/init.js";
import { MAX_TIME_LIMIT_MS, runTests, type TestRun } from "../core/test-runner/run.js";

export interface TestCommandOptions {
  init?: boolean;
  grep?: string;
  browser?: string;
  workers?: string;
  retries?: string;
  timeLimit?: string;
  updateBaselines?: boolean;
}

export interface TestCommandIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const EXIT_CODES: Record<TestRun["status"], number> = {
  passed: 0,
  passed_with_flaky: 0,
  failed: 1,
  no_tests: 2,
  timed_out: 2,
  error: 2,
};

/** The value of a numeric option, or a sentence saying what it takes. */
function numberOption(flag: string, value: string | undefined, min: number, max: number, whole = true): number | undefined | string {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n < min || n > max || (whole && !Number.isInteger(n))) {
    return `${flag} takes a ${whole ? "whole " : ""}number from ${min} to ${max}, not ${JSON.stringify(value)}.`;
  }
  return n;
}

/** The browser an option names, or a sentence saying what it takes. */
function browserOption(value: string | undefined): { browser?: BrowserName } | string {
  try {
    return { browser: checkBrowser(value) };
  } catch {
    const [last, ...others] = [...BROWSER_NAMES].reverse();
    return `--browser takes ${others.reverse().join(", ")} or ${last}, not ${JSON.stringify(value)}.`;
  }
}

function init(projectDir: string, io: TestCommandIo): number {
  const { created, kept } = initTests(projectDir);
  for (const file of created) io.out(`Created ${file}`);
  for (const file of kept) io.out(`Kept ${file}, which was already there`);
  io.out("Run the tests with: pixelcheck test");
  if (created.length > 0) {
    io.out("For type checking in your editor, install the types: npm install -D @playwright/test (PixelCheck then runs your tests with that copy)");
  }
  return 0;
}

/** What is printed under Playwright's own output. */
export function runLines(run: TestRun): string[] {
  const { passed, failed, flaky, skipped, did_not_run } = run;
  const counts = [`${passed} passed`, `${failed} failed`, `${flaky} flaky`, `${skipped} skipped`];
  if (did_not_run > 0) counts.push(`${did_not_run} did not run`);
  const by = run.playwright
    ? `${run.browser ? ` in ${BROWSER_TITLE[run.browser]}` : ""} (Playwright ${run.playwright.version}, ${run.playwright.from === "project" ? "the project's own" : "PixelCheck's"})`
    : "";
  return [
    ...(run.playwright ? [`${counts.join(", ")}${by}`] : []),
    ...(run.error ? [run.error] : []),
    ...(run.detail ? [run.detail] : []),
    ...run.notes.map((note) => `Note: ${note}`),
    ...(run.report ? [`Report: ${run.report}`] : []),
  ];
}

/** Run the command in `projectDir` and return its exit code. */
export async function testCommand(
  files: string[],
  opts: TestCommandOptions,
  io: TestCommandIo,
  projectDir: string = process.cwd(),
): Promise<number> {
  if (opts.init) return init(projectDir, io);

  const workers = numberOption("--workers", opts.workers, 1, 64);
  const retries = numberOption("--retries", opts.retries, 0, 10);
  const limit = numberOption("--time-limit", opts.timeLimit, 0.1, MAX_TIME_LIMIT_MS / 60_000, false);
  const browser = browserOption(opts.browser);
  for (const wrong of [workers, retries, limit, browser]) {
    if (typeof wrong !== "string") continue;
    io.err(wrong);
    return 2;
  }

  // The run has a process group of its own, so Ctrl-C reaches only this process.
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, onSignal);
  try {
    const run = await runTests({
      projectDir,
      files,
      grep: opts.grep,
      ...(browser as Exclude<typeof browser, string>),
      workers: workers as number | undefined,
      retries: retries as number | undefined,
      timeLimitMs: limit === undefined ? undefined : Math.round((limit as number) * 60_000),
      updateBaselines: opts.updateBaselines,
      signal: stop.signal,
      output: "terminal",
    });
    io.out("");
    const exitCode = EXIT_CODES[run.status];
    for (const line of runLines(run)) (exitCode === 2 ? io.err : io.out)(line);
    return exitCode;
  } catch (err) {
    if (!(err instanceof CallCancelledError)) throw err;
    io.err("Interrupted: the tests, their browsers and their web server were stopped.");
    return 130;
  } finally {
    for (const s of signals) process.off(s, onSignal);
  }
}
