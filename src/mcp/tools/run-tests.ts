/**
 * `run_tests`: run the project's own Playwright tests and say what failed.
 *
 * The run itself is `pixelcheck test` (src/core/test-runner/run.ts), with
 * its time limit, its one run at a time per project and its way of ending
 * every process it started. This file adds what a reply to a model needs:
 * a bounded size, what a page may have written in a fence, and no secrets.
 *
 * It runs only tests of the folder the server was started in, and it can
 * change neither a test nor a baseline image: that is why it has no
 * argument for either. It cannot keep the caller from editing them with
 * tools of its own, so the description says what not to do, and the reply
 * says when the tests check less than they did.
 */
import * as path from "node:path";

import { BROWSER_NAMES, browserField, checkBrowser } from "../../core/browser/browser-name.js";
import { clipText } from "../../core/error-text.js";
import { RunTestsResultSchema, type RunTestsResult } from "../../core/result-schema.js";
import { hasProgressListener, reportProgress, type Progress } from "../../core/jobs/progress.js";
import type { TestProgress } from "../../core/test-runner/progress.js";
import { ARTIFACTS_FOLDER, DEFAULT_TIME_LIMIT_MS, MAX_TIME_LIMIT_MS, runTests, type TestRun } from "../../core/test-runner/run.js";
import { secretMask, secretValues } from "../../core/test-runner/secret-values.js";
import { WAIT_ARG } from "../job-calls.js";
import { newPageTextMarker } from "../page-text.js";
import { stampedTextResult, type ToolResult } from "../result.js";
import type { ToolCallContext, ToolDefinition } from "../registry.js";

/** The longest reply, in characters, and the most failures it lists. */
const REPLY_MAX_CHARS = 6_000;
const LISTED_FAILURES = 10;
/** What one failure may say, its fence included, when there is room for it, and the least worth sending. */
const ERROR_MAX_CHARS = 400;
const ERROR_MIN_CHARS = 120;
/** Longest of the other texts in the reply. */
const TITLE_MAX_CHARS = 160;
/** A title, once the messages have had to be cut to less than `ERROR_TIGHT_CHARS`. */
const TITLE_TIGHT_CHARS = 80;
const ERROR_TIGHT_CHARS = 240;
const NOTE_MAX_CHARS = 300;
const DETAIL_MAX_CHARS = 1_000;

/** The label of the fence: a page wrote the text, or a test did. */
const FROM_TESTS = "tests:";

type Reply = Omit<RunTestsResult, "schema_version">;

/** The run as the reply tells it: without secrets, fenced, and at most `REPLY_MAX_CHARS` long. */
export function runTestsReply(run: TestRun, mask: (text: string) => string): Reply {
  const marker = newPageTextMarker();
  // Masked before it is cut: the first half of a password is no longer the password.
  const said = (text: string, max: number): string => {
    const fence = marker.wrap("x", FROM_TESTS).length - 1;
    return marker.wrap(clipText(mask(text), max - fence), FROM_TESTS);
  };
  const plain = (text: string, max: number): string => clipText(mask(text), max);

  // Named once: in each path of each failure it would take the room of the messages.
  const artifactsDir = run.results && run.failures.length > 0 ? path.posix.join(path.posix.dirname(run.results), ARTIFACTS_FOLDER) : null;
  const inArtifacts = (file: string | null): string | null =>
    file && artifactsDir ? path.posix.relative(artifactsDir, file) : file;

  const withFailures = (listed: number, errorMax: number): Reply => {
    const total = run.failures.length;
    return {
      status: run.status,
      ...browserField(run.browser),
      error: run.error === null ? null : plain(run.error, NOTE_MAX_CHARS * 2),
      detail: run.detail === null ? null : said(run.detail, DETAIL_MAX_CHARS),
      passed: run.passed,
      failed: run.failed,
      flaky: run.flaky,
      skipped: run.skipped,
      did_not_run: run.did_not_run,
      assertions: run.assertions,
      new_baselines: run.new_baselines,
      duration_ms: run.duration_ms,
      artifacts_dir: artifactsDir,
      failures: run.failures.slice(0, listed).map((f) => ({
        file: f.file,
        line: f.line,
        title: plain(f.title, errorMax < ERROR_TIGHT_CHARS ? TITLE_TIGHT_CHARS : TITLE_MAX_CHARS),
        error: said(f.error, errorMax),
        trace: inArtifacts(f.trace),
        screenshot: inArtifacts(f.screenshot),
        diff: inArtifacts(f.diff),
      })),
      notes: [
        ...run.notes.map((note) => plain(note, NOTE_MAX_CHARS)),
        ...(listed < total ? [`${listed} of ${total} failures are listed. The file in \`results\` has all of them.`] : []),
      ],
      playwright: run.playwright,
      report: run.report,
      results: run.results,
    };
  };
  const fits = (reply: Reply): boolean => JSON.stringify(reply).length + `"schema_version":"3.0.0",`.length <= REPLY_MAX_CHARS;

  // Shorter messages first, then fewer failures: a name and a line are worth more than half a message.
  for (let listed = Math.min(LISTED_FAILURES, run.failures.length); listed > 0; listed--) {
    for (let errorMax = ERROR_MAX_CHARS; errorMax >= ERROR_MIN_CHARS; errorMax -= 20) {
      const reply = withFailures(listed, errorMax);
      if (fits(reply)) return reply;
    }
  }
  return withFailures(0, ERROR_MIN_CHARS);
}

/** What a job has of a run that is not over: the counts, and what failed so far, without secrets and fenced. */
export function progressReport(progress: TestProgress, mask: (text: string) => string): Progress {
  const { total, failures, ...counts } = progress;
  const marker = newPageTextMarker();
  return {
    done: counts.passed + counts.failed + counts.flaky + counts.skipped,
    total: total ?? undefined,
    doing: "running the tests",
    partial: {
      ...counts,
      failures: failures.map(({ file, line, title, error }) => ({
        file,
        line,
        title: clipText(mask(title), TITLE_MAX_CHARS),
        error: marker.wrap(clipText(mask(error), ERROR_TIGHT_CHARS), FROM_TESTS),
      })),
    },
  };
}

const DID_NOT_RUN: ReadonlySet<TestRun["status"]> = new Set(["error", "no_tests", "timed_out"]);

async function handler(args: Record<string, unknown>, ctx?: ToolCallContext): Promise<ToolResult> {
  const projectDir = process.cwd();
  const maskSoFar = hasProgressListener() ? secretMask(secretValues(projectDir)) : null;
  const run = await runTests({
    projectDir,
    files: Array.isArray(args.files) ? args.files.map(String) : undefined,
    grep: typeof args.grep === "string" ? args.grep : undefined,
    browser: checkBrowser(args.browser),
    workers: typeof args.workers === "number" ? args.workers : undefined,
    retries: typeof args.retries === "number" ? args.retries : undefined,
    timeLimitMs: typeof args.timeout_ms === "number" ? args.timeout_ms : undefined,
    signal: ctx?.signal,
    whenRunning: "If run_tests started it, job_status with its job_id says when it has ended; then retry.",
    // Standard output is the connection to the client.
    output: "file",
    ...(maskSoFar ? { onProgress: (progress) => reportProgress(progressReport(progress, maskSoFar)) } : {}),
  });
  const reply = runTestsReply(run, secretMask(secretValues(projectDir)));
  const result = stampedTextResult("RunTestsResult", RunTestsResultSchema, reply as RunTestsResult);
  return DID_NOT_RUN.has(run.status) ? { ...result, isError: true } : result;
}

const inputSchema = {
  type: "object",
  properties: {
    files: {
      type: "array",
      items: { type: "string" },
      description: "Files or folders; file:12 for the test on line 12. Default all.",
    },
    grep: { type: "string", description: "Title regex." },
    browser: { type: "string", enum: BROWSER_NAMES, description: "Default: as the project is configured." },
    workers: { type: "integer", minimum: 1, maximum: 64 },
    retries: { type: "integer", minimum: 0, maximum: 10 },
    timeout_ms: {
      type: "integer",
      minimum: 1_000,
      maximum: MAX_TIME_LIMIT_MS,
      description: `Whole run. Default ${DEFAULT_TIME_LIMIT_MS}.`,
    },
    ...WAIT_ARG,
  },
};

export const runTestsTool: ToolDefinition = {
  name: "run_tests",
  description:
    "Run this project's Playwright tests; returns counts and each failure's file, line, error, trace and screenshot. No API key. " +
    "When one fails, first find out whether the page is broken or the test is out of date; " +
    "never delete an assertion, add skip or loosen a limit to make it pass. " +
    "Tests are the user's code, run with the user's rights: the network guard does not apply.",
  kind: "preset",
  resultSchema: "RunTestsResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  sideEffects: ["navigation", "state_changing", "fs_reads", "fs_writes_artifacts"],
  requires: { apiKeys: [], browser: true },
  strictArgs: true,
  inputSchema,
  handler,
};
