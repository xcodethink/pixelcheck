/**
 * Which test a `file:line` means.
 *
 * Playwright runs the test of a line only when that is the line its `test(`
 * is on. The line of a failure is one inside the test, and so is the line a
 * person has the cursor on, so a line is first looked up: Playwright lists
 * where its tests start (progress-reporter.ts), and where one ends is read
 * from the file.
 */
import { clipText } from "../error-text.js";
import type { TestPlace } from "./progress-reporter.js";
import { withoutText } from "./test-code-counts.js";

export type { TestPlace };

/** How many tests an answer names, and how much of each title. */
const NEARBY = 3;
const TITLE_MAX_CHARS = 60;

/** The last line of the call that starts at `line` and `column` (both from 1); null when it cannot be found. */
export function lastLineOfCall(source: string, line: number, column: number): number | null {
  const code = withoutText(source);
  const lines = code.split("\n");
  if (line > lines.length) return null;
  const start = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1;
  let at = code.indexOf("(", start);
  if (at === -1) return null;
  for (let depth = 0; at < code.length; at++) {
    if ("([{".includes(code[at]!)) depth++;
    // `each(rows)("title", …)` goes on with what the call returns.
    else if (")]}".includes(code[at]!) && --depth === 0 && !/^\s*\(/.test(code.slice(at + 1, at + 20))) return code.slice(0, at).split("\n").length;
  }
  return null;
}

/**
 * The line Playwright knows the test on `line` by, or null when the line is
 * in none. `places` are those of the file, and `source` is its text. The
 * first line of a group stays as it is: Playwright runs the whole group.
 */
export function lineOfTest(places: readonly TestPlace[], source: string, line: number): number | null {
  if (places.some((p) => p.line === line)) return line;
  const tests = places.filter((p) => p.title !== null).sort((a, b) => a.line - b.line);
  const test = tests.filter((t) => t.line < line).at(-1);
  if (!test) return null;
  const next = tests.find((t) => t.line > line)?.line ?? Infinity;
  const last = lastLineOfCall(source, test.line, test.column) ?? next - 1;
  return line <= last ? test.line : null;
}

/** What is said of a `line` of `file` that is in no test. `places` are those of the file. */
export function noTestAt(file: string, line: number, places: readonly TestPlace[]): string {
  const tests = places.filter((p, i, all) => p.title !== null && all.findIndex((q) => q.line === p.line && q.title !== null) === i);
  const nearby = tests.sort((a, b) => Math.abs(a.line - line) - Math.abs(b.line - line)).slice(0, NEARBY).sort((a, b) => a.line - b.line);
  const named = nearby.map((t) => `line ${t.line} ("${clipText(t.title!, TITLE_MAX_CHARS)}")`);
  const listed = named.length > 1 ? `The tests nearby are on ${named.slice(0, -1).join(", ")} and ${named.at(-1)}` : `The test nearest to it is on ${named[0]}`;
  return `No test is on line ${line} of ${file}. ${listed}. Give a line of one of them, or the file without a line.`;
}
