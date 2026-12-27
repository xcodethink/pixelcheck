/**
 * Reads the report Playwright wrote (`results.json`, from its own JSON
 * reporter) and says how the run went.
 *
 * A run counts as passed only when everything agrees: the file is whole, at
 * least one test ran, none failed, and Playwright ended with exit code 0.
 * Anything else has a status of its own.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";

import { clipText } from "../error-text.js";
import { lastLineOfCall } from "./test-lines.js";

const ErrorSchema = z.object({ message: z.string().optional() });
const LocationSchema = z.object({ file: z.string(), line: z.number() });

const AttemptSchema = z.object({
  status: z.string().optional(),
  error: ErrorSchema.optional(),
  errors: z.array(ErrorSchema).default([]),
  errorLocation: LocationSchema.optional(),
  attachments: z.array(z.object({ name: z.string(), path: z.string().optional() })).default([]),
});

const TestSchema = z.object({
  expectedStatus: z.string(),
  projectName: z.string().default(""),
  results: z.array(AttemptSchema),
  status: z.enum(["expected", "unexpected", "flaky", "skipped"]),
});

const SpecSchema = z.object({ title: z.string(), file: z.string(), line: z.number(), column: z.number().optional(), tests: z.array(TestSchema) });

const SuiteSchema = z.object({
  title: z.string(),
  specs: z.array(SpecSchema),
  get suites() {
    return z.array(SuiteSchema).optional();
  },
});

const ReportSchema = z.object({
  config: z.object({ rootDir: z.string() }),
  suites: z.array(SuiteSchema),
  errors: z.array(ErrorSchema),
  // Older versions of Playwright do not write it.
  stats: z
    .object({
      duration: z.number(),
      expected: z.number(),
      unexpected: z.number(),
      flaky: z.number(),
      skipped: z.number(),
    })
    .optional(),
});

type Report = z.infer<typeof ReportSchema>;
type Suite = z.infer<typeof SuiteSchema>;
type Spec = z.infer<typeof SpecSchema>;
type Test = z.infer<typeof TestSchema>;
type Attempt = z.infer<typeof AttemptSchema>;

/**
 * - `passed`: every test that ran passed.
 * - `passed_with_flaky`: so did every test, but some only when run again.
 * - `failed`: at least one test failed, or Playwright says the run did.
 * - `no_tests`: no test ran: none was found, or all are skipped.
 * - `timed_out`: the run reached its time limit; the counts are of what had finished.
 * - `error`: the tests could not be run.
 */
export type TestRunStatus = "passed" | "passed_with_flaky" | "failed" | "no_tests" | "timed_out" | "error";

export interface TestFailure {
  /** The test file, from the project folder. */
  file: string;
  /** The line that failed, or the line the test starts on when that is not in the test: `error` then begins with where it is. */
  line: number;
  /** The names of its groups and its own; with more than one browser project, the project first. */
  title: string;
  /** What Playwright said, without colours, stack and call log. It can quote the page. */
  error: string;
  /** Files, from the project folder; null when there is none. */
  trace: string | null;
  screenshot: string | null;
  /** The picture of what differs from the baseline. */
  diff: string | null;
}

/** How a finished run went. */
export interface TestSummary {
  status: Exclude<TestRunStatus, "timed_out">;
  /** Why there is no result, or why a run without a failed test failed. */
  error: string | null;
  /** What Playwright said about it. */
  detail: string | null;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  /** Tests that neither ran nor were skipped, because the run ended before them. */
  did_not_run: number;
  duration_ms: number;
  failures: TestFailure[];
  /** Baseline images that did not exist and were written by this run. */
  new_baselines: number;
  /** The test files in the report, from the project folder. */
  files: string[];
  /** The browser Playwright looked for and did not find. */
  missing_browser: string | null;
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
/** A line of the source excerpt Playwright adds: `> 12 | code`, and the marker under it. */
const EXCERPT = /^\s*(?:>\s*)?\d*\s*\|/;
const MISSING_BASELINE = /A snapshot doesn't exist at .*, writing actual/;
const MISSING_BROWSER = /Executable doesn't exist at (.+)/;

/** `text` without terminal colour codes. */
export function withoutColours(text: string): string {
  return text.replace(ANSI, "");
}

/**
 * Playwright's message without what only repeats or decorates it. Of the
 * call log, only what was waited for stays: other lines quote the values the
 * test typed.
 */
export function plainError(message: string): string {
  const lines = withoutColours(message).split(/\r?\n/);
  const logAt = lines.findIndex((line) => /^\s*Call log:/.test(line));
  const said = logAt === -1 ? lines : lines.slice(0, logAt);
  const waitedFor = logAt === -1 ? undefined : lines.slice(logAt).find((line) => /^\s*-?\s*waiting for /.test(line));
  return [...said, ...(waitedFor && !message.includes("Locator:") ? [waitedFor] : [])]
    .filter((line) => !/^\s+at .+:\d+/.test(line) && !EXCERPT.test(line) && !/^\s*[╔║╚]/.test(line))
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/** `text` as a report, or null when it is cut short or is something else. */
export function parseReport(text: string): Report | null {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  const report = ReportSchema.safeParse(json);
  if (!report.success) return null;
  const counted = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  for (const { test } of testsOf(report.data)) counted[test.status]++;
  const { stats } = report.data;
  const whole = !stats || Object.entries(counted).every(([status, n]) => stats[status as keyof typeof counted] === n);
  return whole ? report.data : null;
}

interface ReportedTest {
  titles: string[];
  spec: Spec;
  test: Test;
}

function testsOf(report: Report): ReportedTest[] {
  const found: ReportedTest[] = [];
  const visit = (suite: Suite, titles: string[]): void => {
    for (const spec of suite.specs) {
      for (const test of spec.tests) found.push({ titles: [...titles, spec.title], spec, test });
    }
    for (const inner of suite.suites ?? []) visit(inner, [...titles, inner.title]);
  };
  // The outermost suites are the files; their titles are the file names.
  for (const file of report.suites) visit(file, []);
  return found;
}

function errorsOf(attempt: Attempt | undefined): string[] {
  if (!attempt) return [];
  // `error` is the first of `errors`, without the excerpt and the stack.
  const [, ...rest] = attempt.errors;
  const first = attempt.error ?? attempt.errors[0];
  return [first, ...rest].flatMap((e) => (e?.message ? [plainError(e.message)] : []));
}

/** The last line of the test `spec` in `file`; null when the file does not tell. */
function lastLine(file: string, { line, column = 1 }: Spec): number | null {
  try {
    return lastLineOfCall(fs.readFileSync(file, "utf8"), line, column);
  } catch {
    return null;
  }
}

export interface SummaryOptions {
  projectDir: string;
  /** What Playwright ended with; null when it was ended by a signal. */
  exitCode: number | null;
  /** How long the whole run took. */
  durationMs: number;
}

/** Say how the run in `report` went. */
export function summarize(report: Report, { projectDir, exitCode, durationMs }: SummaryOptions): TestSummary {
  const fromProject = (file: string): string => path.relative(projectDir, file).split(path.sep).join("/");
  const inRoot = (file: string): string => path.resolve(report.config.rootDir, file);
  const tests = testsOf(report);
  const manyProjects = new Set(tests.map((t) => t.test.projectName)).size > 1;

  const failureOf = ({ titles, spec, test }: ReportedTest): TestFailure => {
    const latestFirst = [...test.results].reverse();
    const last = latestFirst.find((r) => errorsOf(r).length > 0) ?? latestFirst[0];
    const file = inRoot(spec.file);
    const at = last?.errorLocation;
    const attached = (matches: (name: string) => boolean): string | null => {
      const found = [last, ...latestFirst].flatMap((r) => r?.attachments ?? []).find((a) => a.path && matches(a.name));
      return found?.path ? fromProject(found.path) : null;
    };
    const said = errorsOf(last).join("\n");
    const inTest = at !== undefined && path.resolve(at.file) === file && at.line >= spec.line && at.line <= (lastLine(file, spec) ?? Infinity);
    const elsewhere = at && !inTest && said ? `At ${fromProject(path.resolve(at.file))}:${at.line}: ` : "";
    return {
      file: fromProject(file),
      line: inTest ? at.line : spec.line,
      title: `${manyProjects ? `[${test.projectName}] ` : ""}${titles.join(" › ")}`,
      error: elsewhere + said || (test.expectedStatus === "failed" ? "The test is marked as failing, but it passed." : "Playwright gave no reason."),
      trace: attached((name) => name === "trace"),
      screenshot: attached((name) => name === "screenshot"),
      diff: attached((name) => /-diff(\.\w+)?$/.test(name)),
    };
  };

  const count = (status: Test["status"]): number => tests.filter((t) => t.test.status === status).length;
  const notRun = tests.filter(
    ({ test }) => test.status === "skipped" && (test.results.length === 0 || test.expectedStatus !== "skipped"),
  ).length;
  const failures = tests.filter((t) => t.test.status === "unexpected").map(failureOf);
  const runErrors = report.errors.flatMap((e) => (e.message ? [plainError(e.message)] : []));
  const summary: TestSummary = {
    status: "passed",
    error: null,
    detail: runErrors.length > 0 ? runErrors.join("\n") : null,
    passed: count("expected"),
    failed: failures.length,
    flaky: count("flaky"),
    skipped: count("skipped") - notRun,
    did_not_run: notRun,
    duration_ms: Math.round(report.stats?.duration ?? durationMs),
    failures,
    new_baselines: failures.filter((f) => MISSING_BASELINE.test(f.error)).length,
    files: [...new Set(tests.map((t) => fromProject(inRoot(t.spec.file))))].sort(),
    missing_browser: null,
  };

  const ran = summary.passed + summary.failed + summary.flaky;
  const browsers = failures.map((f) => MISSING_BROWSER.exec(f.error)?.[1]?.trim());
  if (failures.length > 0 && browsers.every((b) => b !== undefined)) {
    // Every failure says the same, and none of them is about the page.
    summary.missing_browser = browsers[0]!;
    return { ...summary, status: "error", error: "The browser the tests need is not installed.", failures: [], detail: null };
  }
  if (ran === 0 && runErrors.length > 0) {
    return { ...summary, status: "error", error: "Playwright could not run the tests." };
  }
  if (ran === 0 && notRun === 0) {
    const error = tests.length === 0 ? "No test was found." : `All ${tests.length} tests are skipped, so nothing was checked.`;
    return { ...summary, status: "no_tests", error };
  }
  if (ran === 0) return { ...summary, status: "error", error: "The run ended before any test had run." };
  if (summary.failed > 0) return { ...summary, status: "failed" };
  if (exitCode !== 0) {
    const error =
      runErrors.length > 0
        ? "No test failed, but the run did."
        : summary.flaky > 0
          ? "Some tests passed only when run again, and this project's configuration counts that as a failure."
          : `No test failed, but Playwright ended with exit code ${exitCode}.`;
    return { ...summary, status: "failed", error };
  }
  return { ...summary, status: summary.flaky > 0 ? "passed_with_flaky" : "passed" };
}

/** `error` cut to `max` characters, for a list of failures. */
export function clipFailure(failure: TestFailure, max: number): TestFailure {
  return { ...failure, error: clipText(failure.error, max) };
}
