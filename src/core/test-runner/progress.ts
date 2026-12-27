/**
 * How far a test run is, read from the lines progress-reporter.ts writes
 * while it runs. The results of the run come from Playwright's own report,
 * not from here.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { ProgressLine, ProjectBrowser, TestPlace } from "./progress-reporter.js";
import { plainError } from "./report-summary.js";

/** How often the file is looked at. */
const LOOK_EVERY_MS = 500;
/** The failures kept, the first ones. The rest are counted. */
const FAILURES_KEPT = 10;

export interface TestProgress {
  /** All tests of the run; null until Playwright has found them. */
  total: number | null;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  failures: Array<{ file: string; line: number; title: string; error: string }>;
}

/** The reporter as Playwright takes it, or null when it cannot be named: a comma would end the name. */
export function progressReporter(): string | null {
  const file = fileURLToPath(new URL("./progress-reporter.js", import.meta.url));
  return file.includes(",") || !fs.existsSync(file) ? null : file;
}

/** What Playwright found, without running a test. */
export interface Listed {
  projects: ProjectBrowser[];
  /** Where the tests and their groups start, when that was asked for. */
  places: TestPlace[];
}

/** What the reporter wrote to `file` first, or null when it did not. */
export function readListed(file: string): Listed | null {
  try {
    const { projects, places = [] } = JSON.parse(fs.readFileSync(file, "utf8").split("\n", 1)[0]!) as Partial<Extract<ProgressLine, { total: number }>>;
    return Array.isArray(projects) ? { projects, places } : null;
  } catch {
    return null;
  }
}

/**
 * Follow the lines written to `file`, and call `onProgress` when there are
 * new ones. Returns a function that reads the last of them, stops, and
 * deletes the file.
 */
export function followProgress(file: string, projectDir: string, onProgress: (progress: TestProgress) => void): () => void {
  const progress: TestProgress = { total: null, passed: 0, failed: 0, flaky: 0, skipped: 0, failures: [] };
  let manyProjects = false;
  let read = 0;

  const add = (line: ProgressLine): void => {
    if ("total" in line) {
      progress.total = line.total;
      manyProjects = line.projects.length > 1;
      return;
    }
    if (line.outcome === "expected") progress.passed++;
    else if (line.outcome === "flaky") progress.flaky++;
    else if (line.outcome === "skipped") progress.skipped++;
    else {
      progress.failed++;
      if (progress.failures.length === FAILURES_KEPT) return;
      progress.failures.push({
        file: path.relative(projectDir, line.file).split(path.sep).join("/"),
        line: line.line,
        title: `${manyProjects ? `[${line.project}] ` : ""}${line.titles.join(" › ")}`,
        error: line.error ? plainError(line.error) : "Playwright gave no reason.",
      });
    }
  };

  const look = (): void => {
    let text: Buffer;
    try {
      text = fs.readFileSync(file).subarray(read);
    } catch {
      return;
    }
    // A line that is still being written is left for the next look.
    const whole = text.subarray(0, text.lastIndexOf("\n") + 1);
    if (whole.length === 0) return;
    read += whole.length;
    for (const line of whole.toString("utf8").trimEnd().split("\n")) {
      try {
        add(JSON.parse(line) as ProgressLine);
      } catch {
        // Not one of ours: the tests can write to the file too.
      }
    }
    onProgress(structuredClone(progress));
  };

  const timer = setInterval(look, LOOK_EVERY_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    look();
    fs.rmSync(file, { force: true });
  };
}
