/**
 * `pixelcheck record`: use a site by hand in Playwright's recorder, and save
 * what was done as a test of the project.
 *
 * The recorder writes everything that is typed into its file. So that file
 * is a temporary one only this user can read, and the test is made from it
 * with environment variables in place of the values.
 *
 * Exit codes: 0 saved, 1 recorded but not saved, 2 nothing could be or was
 * recorded, 130 stopped with Ctrl+C.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

import { chromium } from "playwright";

import { recordedTest } from "../core/codegen/recorded-code.js";
import { NotWritableError } from "../core/codegen/redact-values.js";
import { checkTestFile, TestFileError, testTitle, writeTestFile, type TestFileTarget } from "../core/codegen/test-file.js";
import { clipText } from "../core/error-text.js";
import { PRIVATE_ENV_KEYS } from "../core/private-env.js";
import { createOwnedTempDir } from "../core/temp-dir.js";
import { endRun } from "../core/test-runner/process-tree.js";
import { secretValues } from "../core/test-runner/secret-values.js";
import { redactText, redactUrl } from "../core/url-redaction.js";

export interface RecordCommandOptions {
  output: string;
  keepValues?: boolean;
  overwrite?: boolean;
}

export interface RecordCommandIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface Recorder {
  /** Why it cannot open its window here. */
  missing: string | null;
  /** Record at `address` into `output`, until the window is closed or `stop` is aborted. */
  record: (address: string, output: string, stop: AbortSignal) => Promise<RecorderEnd>;
}

export interface RecorderEnd {
  exitCode: number | null;
  /** The error it ended with, when it printed one. */
  error?: string;
}

/** Settings of Playwright's that make it write another language, open no recorder, or print what is typed. */
const NOT_FOR_THE_RECORDER = new Set(["TEST_INSPECTOR_LANGUAGE", "PW_CODEGEN_NO_INSPECTOR", "DEBUG"]);

function recorderEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !PRIVATE_ENV_KEYS.has(name.toUpperCase()) && !NOT_FOR_THE_RECORDER.has(name.toUpperCase())),
  );
}

function whyMissing(): string | null {
  if (!fs.existsSync(chromium.executablePath())) {
    return "The recorder needs the browser with a window (full Chromium), which is not installed. Install it with: pixelcheck install --headed";
  }
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return "There is no screen to open the recorder's window on: neither DISPLAY nor WAYLAND_DISPLAY is set. Record on a computer with a screen.";
  }
  return null;
}

/** `playwright codegen` of the Playwright that PixelCheck uses. */
export function playwrightRecorder(): Recorder {
  return {
    missing: whyMissing(),
    record: async (address, output, stop) => {
      const cli = path.join(path.dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), "cli.js");
      const recorder = spawn(process.execPath, [cli, "codegen", "--target", "playwright-test", "--output", output, address], {
        cwd: path.dirname(output),
        env: recorderEnvironment(),
        stdio: ["ignore", "ignore", "pipe"],
        // A process group of its own, as for a test run: Ctrl+C reaches only this process, which ends it.
        detached: process.platform !== "win32",
      });
      let said = "";
      recorder.stderr.setEncoding("utf8").on("data", (text: string) => (said = (said + text).slice(-20_000)));
      let ending: Promise<void> | undefined;
      const onStop = (): void => void (ending ??= endRun(recorder));
      stop.addEventListener("abort", onStop, { once: true });
      if (stop.aborted) onStop();
      try {
        const exitCode = await new Promise<number | null>((resolve, reject) => {
          recorder.once("error", reject);
          recorder.once("close", (code) => resolve(code));
        });
        await ending;
        return { exitCode, error: /\b\w*Error: (.+)$/m.exec(said)?.[1] };
      } finally {
        stop.removeEventListener("abort", onStop);
      }
    },
  };
}

function siteAddress(address: string): string | undefined {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  return url && /^https?:$/.test(url.protocol) ? url.href : undefined;
}

function readRecording(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Run the command and return its exit code. */
export async function recordCommand(address: string, opts: RecordCommandOptions, io: RecordCommandIo, recorder: Recorder = playwrightRecorder()): Promise<number> {
  const url = siteAddress(address);
  if (url === undefined) {
    io.err(`${JSON.stringify(redactText(address))} is not the address of a web page. Give it in full, such as https://example.com/login`);
    return 2;
  }
  const target: TestFileTarget = { file: opts.output, overwrite: opts.overwrite, toReplace: "--overwrite" };
  try {
    checkTestFile(target);
  } catch (err) {
    if (!(err instanceof TestFileError)) throw err;
    io.err(err.message);
    return 2;
  }
  if (recorder.missing !== null) {
    io.err(recorder.missing);
    return 2;
  }

  io.out(`Opening Playwright's recorder at ${redactUrl(url)}`);
  io.out("Use the site as a visitor would. The test is saved when you close the browser window. Ctrl+C stops without saving.");
  io.out(
    "This is an ordinary browser: PixelCheck's network guard does not check where it goes, so the pages you open can reach this computer and your private network.",
  );
  io.out(
    opts.keepValues
      ? "What you type into ordinary fields, such as an email address or a city, is saved in the test. Passwords, codes, card numbers, tokens and whatever is not clearly ordinary are not."
      : "What you type is not saved in the test, which reads it from environment variables. The recorder's own window does show it.",
  );

  const dir = createOwnedTempDir("pixelcheck-recording-");
  // As for a test run: these reach only this process, which then ends the recorder.
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const s of signals) process.on(s, onSignal);
  try {
    const recording = path.join(dir, "recording.ts");
    const end = await recorder.record(url, recording, stop.signal);
    if (stop.signal.aborted) {
      io.err("Stopped. Nothing was saved.");
      return 130;
    }
    return save(readRecording(recording), end, target, opts.keepValues === true, io);
  } finally {
    for (const s of signals) process.off(s, onSignal);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function save(source: string, end: RecorderEnd, target: TestFileTarget, keepValues: boolean, io: RecordCommandIo): number {
  const failure = end.exitCode === 0 ? "" : ` The recorder ended with an error${end.error ? `: ${clipText(redactText(end.error), 300)}` : "."}`;
  try {
    const { shown, project } = checkTestFile(target);
    const test = source === "" ? undefined : recordedTest(source, { name: testTitle(shown), keepValues, projectSecrets: secretValues(project) });
    if (!test || test.actions === 0) {
      io.err(`Nothing was recorded, so no test was saved.${failure}`);
      return 2;
    }
    writeTestFile(target, test.code);
    io.out(`Saved ${shown}: ${test.actions} ${test.actions === 1 ? "step" : "steps"}.`);
    if (failure !== "") io.out(`Its last steps may be missing.${failure}`);
    if (test.env.length > 0) {
      io.out("Set these environment variables before it runs, in the shell or in the project's .env file:");
      for (const { name, value } of test.env) io.out(`- ${name}: ${value}`);
    }
    for (const note of test.notes) io.out(note);
    io.out(`Run it with: pixelcheck test ${shown}`);
    return 0;
  } catch (err) {
    if (!(err instanceof NotWritableError || err instanceof TestFileError)) throw err;
    io.err(`The recording was not saved. ${err.message}`);
    return 1;
  }
}
