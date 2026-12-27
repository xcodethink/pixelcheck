/**
 * Run a project's Playwright tests in a process of their own.
 *
 * Playwright does the work: running in parallel, retries, traces, image
 * comparison and the HTML report. This module chooses the copy of
 * Playwright, starts it, limits its time, stops everything it started when
 * the run is cancelled, and reads the results from the file it wrote, never
 * from what it printed.
 *
 * The test files are the project's own code and run with the user's rights:
 * the network guard of the page tools does not apply to them, in any
 * browser. PixelCheck's own keys are taken out of their environment.
 */
import { spawn, type ChildProcess, type StdioOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { newHome } from "../browser/browser-home.js";
import { browserField, type BrowserName, type OtherBrowser } from "../browser/browser-name.js";
import { CallCancelledError } from "../call-scope.js";
import { FileLockTimeout, withFileLock } from "../file-lock.js";
import { pixelcheckHome } from "../home-dir.js";
import { PRIVATE_ENV_KEYS } from "../private-env.js";
import { loadProjectEnvFile } from "../project-env.js";
import { ensureReportsGitignore } from "../report-dir.js";
import { browserAt, installAdvice, missingBrowser, NO_PROJECTS, noProjectIn, projectsIn } from "./browser-choice.js";
import { deleteFolders } from "./browser-folders.js";
import { runnerPreload } from "./module-hook.js";
import { endRun } from "./process-tree.js";
import { followProgress, progressReporter, readListed, type Listed, type TestProgress } from "./progress.js";
import { PLACES_VARIABLE, PROGRESS_FILE_VARIABLE } from "./progress-reporter.js";
import { parseReport, summarize, withoutColours, type TestRunStatus, type TestSummary } from "./report-summary.js";
import { resolvePlaywright, type PlaywrightCopy } from "./resolve-playwright.js";
import { compareTestCode } from "./test-code-counts.js";
import { lineOfTest, noTestAt } from "./test-lines.js";

/** How long a whole run may take unless the caller says otherwise. */
export const DEFAULT_TIME_LIMIT_MS = 10 * 60_000;
/** The longest a caller can allow. */
export const MAX_TIME_LIMIT_MS = 30 * 60_000;

/** Where tests are looked for in a project without a Playwright configuration, in this order. */
export const TEST_DIRS = ["tests/e2e", "e2e", "tests"] as const;
/** The configuration files Playwright knows, in the order it looks for them. */
export const CONFIG_FILES = ["ts", "js", "mts", "mjs", "cts", "cjs"].map((ext) => `playwright.config.${ext}`);

/** Where Playwright puts the traces and pictures of failed tests, in the folder of the run. */
export const ARTIFACTS_FOLDER = "test-results";

/** How long a run waits for the one before it: a run that was just cancelled is still ending its processes. */
const PREVIOUS_RUN_WAIT_MS = 3_000;

/** How much of what Playwright printed is quoted when it wrote no results. */
const OUTPUT_TAIL_CHARS = 1_000;

export interface RunTestsOptions {
  /** The project: its tests, its configuration and its `.env` are used, and nothing outside it. */
  projectDir: string;
  /** Test files or folders to run, from the project folder; `file:line` for the test the line is in. All of them by default. */
  files?: readonly string[];
  /** Run only tests whose title matches this regular expression. */
  grep?: string;
  /** The browser to run in: Chromium, or what the project's configuration says, unless one is named. */
  browser?: BrowserName;
  workers?: number;
  retries?: number;
  timeLimitMs?: number;
  /** Accept what the pages look like now as the new baseline images. */
  updateBaselines?: boolean;
  /** Stops the run; `runTests` then throws `CallCancelledError`. */
  signal?: AbortSignal;
  /** What to do when the project's tests are already running, for the refusal. Default: wait for it to end, then retry. */
  whenRunning?: string;
  /** `terminal`: Playwright prints there as it runs. `file`: into `output.log` in the run's folder. */
  output: "terminal" | "file";
  /** Called while the tests run, each time more of them have finished. */
  onProgress?: (progress: TestProgress) => void;
}

export interface TestRun extends Omit<TestSummary, "status" | "files" | "missing_browser"> {
  status: TestRunStatus;
  /** The browser that was named, unless it is Chromium. */
  browser?: OtherBrowser;
  /** The assertions written in the test files of this run. */
  assertions: number;
  /** Things worth knowing that do not change the status. */
  notes: string[];
  /** The Playwright that ran the tests; null when none was started. */
  playwright: { version: string; from: PlaywrightCopy["from"] } | null;
  /** The HTML report and Playwright's own results, from the project folder; null when there are none. */
  report: string | null;
  results: string | null;
}

/** Something the user has to put right before any test can run. */
class CannotRun extends Error {
  constructor(
    readonly status: "no_tests" | "error",
    message: string,
  ) {
    super(message);
  }
}

/** Half of the processor's cores, at most four: each worker runs a browser of its own. */
export function defaultWorkers(cores: number = os.availableParallelism()): number {
  return Math.min(4, Math.max(1, Math.floor(cores / 2)));
}

/** The environment of the test process: this one's and the project's `.env`, without PixelCheck's own secrets. */
export function testEnvironment(projectDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  loadProjectEnvFile(path.join(projectDir, ".env"), env);
  for (const name of Object.keys(env)) if (PRIVATE_ENV_KEYS.has(name.toUpperCase())) delete env[name];
  return env;
}

interface TestFile {
  /** From the project folder. */
  file: string;
  /** Its real path. */
  real: string;
  /** What Playwright gets: a regular expression for the full path. */
  filter: string;
  line?: number;
}

/** A test file as Playwright takes it. */
const withLine = ({ filter, line }: TestFile): string => (line === undefined ? filter : `${filter}:${line}`);

/**
 * Playwright takes file arguments as regular expressions. Each name is
 * checked and written as one that matches that file, or what is in that
 * folder, and nothing else. It cannot start with a dash, so a name is never
 * read as an option.
 */
function locateFile(projectDir: string, given: string): TestFile {
  // Playwright prints a column as well, which says nothing more.
  const [, name, line] = /^(.*?)(?::(\d+)(?::\d+)?)?$/s.exec(given)!;
  const full = path.resolve(projectDir, name!);
  const file = path.relative(projectDir, full);
  let real: string;
  try {
    real = fs.realpathSync(full);
  } catch {
    throw new CannotRun("error", `There is no ${JSON.stringify(name)} in ${projectDir}. Name test files from the project folder, such as tests/e2e/login.spec.ts.`);
  }
  const outside = (p: string): boolean => p.startsWith("..") || path.isAbsolute(p);
  if (outside(file) || outside(path.relative(projectDir, real))) {
    throw new CannotRun("error", `${JSON.stringify(name)} is outside the project folder, ${projectDir}. Only the project's own tests can be run.`);
  }
  const pattern = full.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const filter = fs.statSync(real).isDirectory() ? `^${pattern}${file === "" ? "" : "[\\\\/]"}` : `^${pattern}$`;
  return { file, real, filter, ...(line === undefined ? {} : { line: Number(line) }) };
}

function isFolder(p: string): boolean {
  return fs.statSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
}

/**
 * The folder with the tests of a project that has no configuration. With
 * files named, the project folder itself when one of them is elsewhere.
 */
function testFolder(projectDir: string, files: readonly TestFile[]): string {
  const found = TEST_DIRS.find((dir) => isFolder(path.join(projectDir, dir)));
  const inside = (file: string): boolean => found !== undefined && !path.relative(found, file).startsWith("..");
  if (files.length > 0 && !files.every((f) => inside(f.file))) return projectDir;
  if (found) return path.join(projectDir, found);
  throw new CannotRun(
    "no_tests",
    `There are no tests here: ${projectDir} has no playwright.config.ts and none of the folders ${TEST_DIRS.join(", ")}. ` +
      "`pixelcheck test --init` makes a configuration and an example test.",
  );
}

/** The configuration for a project that has none, kept with the results of the run. */
function writeOwnConfig(runDir: string, testDir: string): string {
  const config = {
    testDir,
    workers: defaultWorkers(),
    use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
  };
  const file = path.join(runDir, "playwright.config.mjs");
  fs.writeFileSync(file, `// Written by PixelCheck: this project has no Playwright configuration.\nexport default ${JSON.stringify(config, null, 2)};\n`);
  return file;
}

function runnerArgs(
  opts: RunTestsOptions,
  files: readonly TestFile[],
  config: string,
  browserArgs: readonly string[],
  runDir: string,
  reporter: string | null,
): string[] {
  return [
    "test",
    ...files.map(withLine),
    `--config=${config}`,
    ...browserArgs,
    // Its value is optional, so another option has to follow it.
    ...(opts.updateBaselines ? ["--update-snapshots"] : []),
    `--reporter=list,json,html${reporter === null ? "" : `,${reporter}`}`,
    `--output=${path.join(runDir, ARTIFACTS_FOLDER)}`,
    "--pass-with-no-tests",
    ...(opts.grep === undefined ? [] : [`--grep=${opts.grep}`]),
    ...(opts.workers === undefined ? [] : [`--workers=${opts.workers}`]),
    ...(opts.retries === undefined ? [] : [`--retries=${opts.retries}`]),
  ];
}

/** Where Playwright's reporters write. The names changed over time, so both are set. */
function reporterEnv(runDir: string): NodeJS.ProcessEnv {
  const results = path.join(runDir, "results.json");
  const report = path.join(runDir, "report");
  return {
    PLAYWRIGHT_JSON_OUTPUT_FILE: results,
    PLAYWRIGHT_JSON_OUTPUT_NAME: results,
    PLAYWRIGHT_HTML_OUTPUT_DIR: report,
    PLAYWRIGHT_HTML_REPORT: report,
    PLAYWRIGHT_HTML_OPEN: "never",
    PW_TEST_HTML_REPORT_OPEN: "never",
  };
}

interface RunnerEnd {
  exitCode: number | null;
  stoppedBy: "cancel" | "time limit" | null;
  durationMs: number;
}

/** Wait for the runner, and end it with all it started when `signal` aborts or the time is up. */
async function waitForRunner(runner: ChildProcess, timeLimitMs: number, signal: AbortSignal | undefined): Promise<RunnerEnd> {
  const started = performance.now();
  let stoppedBy: RunnerEnd["stoppedBy"] = null;
  let stopping: Promise<void> | undefined;
  const stop = (why: "cancel" | "time limit"): void => {
    stoppedBy ??= why;
    stopping ??= endRun(runner);
  };
  const onAbort = (): void => stop("cancel");
  const timer = setTimeout(() => stop("time limit"), timeLimitMs);
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      runner.once("error", reject);
      runner.once("exit", resolve);
    });
    await stopping;
    return { exitCode, stoppedBy, durationMs: performance.now() - started };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

/** Starts Playwright with these arguments and waits until it has ended. A cancelled one throws. */
type Start = (args: string[], env: NodeJS.ProcessEnv, stdio: StdioOptions) => Promise<RunnerEnd>;

/** What starts `playwright` for a run in `projectDir`. The time limit is for all it starts, together. */
function starter(playwright: PlaywrightCopy, projectDir: string, homes: string, timeLimitMs: number, signal: AbortSignal | undefined): Start {
  const endsAt = performance.now() + timeLimitMs;
  const preload = runnerPreload(playwright.aliases, homes);
  return async (args, env, stdio) => {
    const runner = spawn(process.execPath, ["--import", preload, playwright.cli, ...args], {
      cwd: projectDir,
      env: { ...testEnvironment(projectDir), ...env },
      stdio,
      // A process group of its own, so that all of it can be ended. On
      // Windows that would open a window, and a tree is ended by its root.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const end = await waitForRunner(runner, Math.max(0, endsAt - performance.now()), signal);
    if (end.stoppedBy === "cancel") throw new CallCancelledError(signal?.reason);
    return end;
  };
}

/** `file` with forward slashes, as the tests' own names have it. */
function slashes(file: string): string {
  return file.split(path.sep).join("/");
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

const NOTHING_RAN = {
  detail: null,
  passed: 0,
  failed: 0,
  flaky: 0,
  skipped: 0,
  did_not_run: 0,
  duration_ms: 0,
  failures: [],
  new_baselines: 0,
};

const minutes = (ms: number): string => {
  const n = Number((ms / 60_000).toFixed(1));
  return `${n} minute${n === 1 ? "" : "s"}`;
};

/** Files PixelCheck keeps about a project outside it: the lock, and the counts of its assertions. */
function projectRecord(projectDir: string): string {
  const dir = path.join(pixelcheckHome(), "test-runs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, createHash("sha256").update(projectDir).digest("hex").slice(0, 16));
}

/** A pattern for test files that no path matches: only the configuration is read then. */
const NO_FILE = "(?!)";

/**
 * Ask Playwright for the projects of its configuration, and where the tests
 * in `filters` are. This opens no browser and runs no test. The answer goes
 * into `file`; null when there is none.
 */
async function list(filters: readonly string[], config: string, file: string, start: Start): Promise<Listed | null> {
  const reporter = progressReporter();
  if (reporter === null) return null;
  const args = ["test", ...filters, `--config=${config}`, `--reporter=${reporter}`, "--list", "--pass-with-no-tests"];
  await start(args, { [PROGRESS_FILE_VARIABLE]: file, [PLACES_VARIABLE]: "1" }, "ignore");
  return readListed(file);
}

/** `file` with the line its test starts on in place of the one that was given, which can be any line of the test. */
function atItsTest(file: TestFile, places: Listed["places"]): TestFile {
  const here = places.filter((p) => path.relative(file.real, p.file) === "");
  // Without a test, or when they cannot be listed, Playwright says what is wrong.
  if (file.line === undefined || here.length === 0) return file;
  const line = lineOfTest(here, readText(file.real) ?? "", file.line);
  if (line === null) throw new CannotRun("no_tests", noTestAt(slashes(file.file), file.line, here));
  return { ...file, line };
}

/** Run with the project's lock held. `homes` is a folder for the browsers' home folders. */
async function runLocked(opts: RunTestsOptions, projectDir: string, record: string, homes: string): Promise<TestRun> {
  // It may have been cancelled while it waited for the lock.
  if (opts.signal?.aborted) throw new CallCancelledError(opts.signal.reason);
  let files = (opts.files ?? []).map((f) => locateFile(projectDir, f));
  const own = CONFIG_FILES.map((name) => path.join(projectDir, name)).find((file) => fs.existsSync(file));
  const testDir = own ? null : testFolder(projectDir, files);
  const playwright = resolvePlaywright(projectDir);
  const missing = opts.browser && missingBrowser(playwright, opts.browser, projectDir);
  if (missing) throw new CannotRun("error", missing);
  const timeLimitMs = Math.min(MAX_TIME_LIMIT_MS, opts.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS);
  const start = starter(playwright, projectDir, homes, timeLimitMs, opts.signal);
  const withLines = files.some((f) => f.line !== undefined);
  let browserArgs: string[] = [];
  if (withLines || (opts.browser !== undefined && own)) {
    const filters = withLines ? files.map((f) => f.filter) : [NO_FILE];
    const listed = await list(filters, own ?? writeOwnConfig(homes, testDir!), path.join(homes, "listed.jsonl"), start);
    files = files.map((f) => atItsTest(f, listed?.places ?? []));
    if (opts.browser !== undefined && own) {
      const args = projectsIn(opts.browser, listed?.projects ?? null);
      if (args === null) throw new CannotRun("error", noProjectIn(opts.browser, listed!.projects));
      browserArgs = args;
    }
  }
  // A project without a configuration has no projects.
  if (opts.browser !== undefined && !own) browserArgs = projectsIn(opts.browser, NO_PROJECTS)!;

  const testsDir = path.join(projectDir, "reports", "tests");
  const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
  const runDir = path.join(testsDir, id);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  ensureReportsGitignore(testsDir);
  const fromProject = (name: string): string | null =>
    fs.existsSync(path.join(runDir, name)) ? ["reports/tests", id, name].join("/") : null;

  const outputFile = path.join(runDir, "output.log");
  const output = opts.output === "file" ? fs.openSync(outputFile, "w", 0o600) : null;
  const stdio: StdioOptions = output === null ? ["ignore", "inherit", "inherit"] : ["ignore", output, output];
  const reporter = opts.onProgress ? progressReporter() : null;
  const progressFile = path.join(runDir, "progress.jsonl");
  const stopFollowing = reporter === null ? undefined : followProgress(progressFile, projectDir, opts.onProgress!);
  let end: RunnerEnd;
  try {
    end = await start(
      runnerArgs(opts, files, own ?? writeOwnConfig(runDir, testDir!), browserArgs, runDir, reporter),
      { ...reporterEnv(runDir), ...(reporter === null ? {} : { [PROGRESS_FILE_VARIABLE]: progressFile }) },
      stdio,
    );
  } finally {
    stopFollowing?.();
    if (output !== null) fs.closeSync(output);
  }

  const results = readText(path.join(runDir, "results.json"));
  const report = results === null ? null : parseReport(results);
  const about = {
    ...browserField(opts.browser),
    playwright: { version: playwright.version, from: playwright.from },
    report: fromProject("report/index.html"),
    results: fromProject("results.json"),
  };
  const timedOut =
    `The run was stopped after ${minutes(timeLimitMs)}, its time limit, so not every test has a result. ` +
    `Run fewer files at a time, or allow more time (at most ${minutes(MAX_TIME_LIMIT_MS)}).`;

  if (!report) {
    const printed = opts.output === "file" ? withoutColours(readText(outputFile) ?? "").trim().slice(-OUTPUT_TAIL_CHARS) : "";
    const why =
      results === null
        ? `Playwright ended with exit code ${end.exitCode} and wrote no results.`
        : "The results file Playwright wrote is not complete, so it says nothing about the tests.";
    const said = opts.output === "file" ? ` What it printed is in ${fromProject("output.log")}.` : " What it printed is above.";
    return {
      ...NOTHING_RAN,
      ...about,
      ...(end.stoppedBy ? { status: "timed_out", error: timedOut } : { status: "error", error: why + said }),
      detail: printed || null,
      duration_ms: Math.round(end.durationMs),
      assertions: 0,
      notes: [],
    };
  }

  const { files: testFiles, missing_browser, ...summary } = summarize(report, { projectDir, ...end });
  const counted = compareTestCode(projectDir, testFiles, `${record}.json`);
  const notes = [...counted.notes];
  if (summary.new_baselines > 0) {
    const n = summary.new_baselines;
    notes.push(
      `${n} test${n === 1 ? "" : "s"} had no baseline image, so ${n === 1 ? "one was" : "they were"} written and ${n === 1 ? "it counts" : "they count"} as failed. ` +
        "Look at the images before you commit them; the next run compares with them.",
    );
  }
  if (missing_browser) summary.error += ` ${installAdvice(playwright, browserAt(missing_browser))}`;
  if (summary.status === "no_tests" && summary.skipped === 0) {
    const asked = [
      ...(files.length > 0 ? [`the files ${files.map((f) => slashes(f.file) + (f.line === undefined ? "" : `:${f.line}`)).join(", ")}`] : []),
      ...(opts.grep === undefined ? [] : [`the pattern ${JSON.stringify(opts.grep)}`]),
    ];
    const where = testDir ? slashes(path.relative(projectDir, testDir)) || "the project" : "the folders its configuration names";
    summary.error = `No test was found in ${where}${asked.length > 0 ? ` for ${asked.join(" and ")}` : ""}. Test files are named like login.spec.ts or login.test.ts.`;
  }
  return {
    ...summary,
    ...about,
    ...(end.stoppedBy ? { status: "timed_out", error: timedOut } : {}),
    assertions: counted.assertions,
    notes,
  };
}

/**
 * Run the tests and say how it went. A run that could not start is a result
 * too, with status `error` or `no_tests`; only a cancelled run throws.
 */
export async function runTests(opts: RunTestsOptions): Promise<TestRun> {
  if (opts.signal?.aborted) throw new CallCancelledError(opts.signal.reason);
  const projectDir = fs.realpathSync(opts.projectDir);
  const record = projectRecord(projectDir);
  const refused = (status: "no_tests" | "error", error: string): TestRun => ({
    ...NOTHING_RAN, ...browserField(opts.browser), status, error, assertions: 0, notes: [], playwright: null, report: null, results: null,
  });
  try {
    // Two runs at once would share the web server, the test data and the baseline images.
    const locked = async (): Promise<TestRun> => {
      const homes = newHome();
      try {
        return await runLocked(opts, projectDir, record, homes);
      } finally {
        await deleteFolders(homes);
      }
    };
    return await withFileLock(`${record}.lock`, locked, {
      timeoutMs: PREVIOUS_RUN_WAIT_MS,
      staleAfterMs: 60_000,
      refreshMs: 10_000,
    });
  } catch (err) {
    if (err instanceof CannotRun) return refused(err.status, err.message);
    if (err instanceof FileLockTimeout) {
      return refused("error", `The tests of this project are already running, and only one run at a time is allowed. ${opts.whenRunning ?? "Wait for it to end, then retry."}`);
    }
    throw err;
  }
}
