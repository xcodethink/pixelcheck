/**
 * How many assertions and skips a project's test files hold, and whether
 * there are fewer assertions, or more skips, than at the last run.
 *
 * A failing test turns green when its assertion is deleted or the test is
 * skipped. PixelCheck cannot stop an editor from doing that; it can say that
 * it happened. The files are counted as text, not by what a run executed: a
 * test that fails at its first assertion never reaches the others, so the
 * number executed says nothing about the number written.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";

const CountsSchema = z.object({ assertions: z.number(), skips: z.number() });
const RecordSchema = z.object({ version: z.literal(1), files: z.record(z.string(), CountsSchema) });

export type TestCodeCounts = z.infer<typeof CountsSchema>;

/**
 * Comments, quoted text and regular expressions. Matched left to right in
 * one pattern, so a quote inside a comment opens no string, and `//` inside
 * a string or a regular expression opens no comment.
 */
const NOT_CODE =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:^|[(,=:[!&|?{};>\n]|\breturn)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/\w*/g;

/** `source` with spaces for its comments, quoted text and regular expressions: what is left is where it was. */
export function withoutText(source: string): string {
  return source.replace(NOT_CODE, (text) => text.replace(/[^\n]/g, " "));
}

/** The assertions and skips written in `source`. */
export function countTestCode(source: string): TestCodeCounts {
  const code = source.replace(NOT_CODE, (text) => (text.startsWith("//") || text.startsWith("/*") ? " " : '""'));
  const count = (pattern: RegExp): number => code.match(pattern)?.length ?? 0;
  return {
    assertions: count(/(?<![\w$.])expect\s*(?:\.\s*(?:soft|poll)\s*)?\(/g),
    skips: count(/\.\s*(?:skip|fixme)\s*\(/g),
  };
}

function readRecord(file: string): Record<string, TestCodeCounts> {
  try {
    return RecordSchema.parse(JSON.parse(fs.readFileSync(file, "utf8"))).files;
  } catch {
    // None yet, or not readable: this run becomes the first.
    return {};
  }
}

function plural(n: number, one: string): string {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

export interface CountComparison {
  /** The assertions in the files of this run. */
  assertions: number;
  /** One sentence for each thing there is less of than at the last run. */
  notes: string[];
}

/**
 * Count the test files of a run, `files` from `projectDir`, compare them
 * with the record of earlier runs and write the new numbers there. A file
 * that was not part of this run keeps its record, so running a single file
 * does not look like the loss of the others.
 */
export function compareTestCode(projectDir: string, files: readonly string[], recordFile: string): CountComparison {
  const before = readRecord(recordFile);
  const now: Record<string, TestCodeCounts> = {};
  for (const file of files) {
    try {
      now[file] = countTestCode(fs.readFileSync(path.join(projectDir, file), "utf8"));
    } catch {
      // Deleted while the run was going.
    }
  }

  const notes: string[] = [];
  const fewer = Object.keys(now).filter((f) => before[f] && now[f]!.assertions < before[f].assertions);
  if (fewer.length > 0) {
    const lost = fewer.reduce((n, f) => n + before[f]!.assertions - now[f]!.assertions, 0);
    const where = fewer.map((f) => `${f}: ${before[f]!.assertions} to ${now[f]!.assertions}`).join("; ");
    notes.push(`${plural(lost, "assertion")} fewer than at the last run (${where}). A test must not pass because it checks less.`);
  }
  const more = Object.keys(now).filter((f) => before[f] && now[f]!.skips > before[f].skips);
  if (more.length > 0) {
    const added = more.reduce((n, f) => n + now[f]!.skips - before[f]!.skips, 0);
    notes.push(`${plural(added, "skip")} more than at the last run (${more.join(", ")}). A skipped test checks nothing.`);
  }
  const gone = Object.keys(before).filter((f) => !now[f] && !fs.existsSync(path.join(projectDir, f)));
  if (gone.length > 0) {
    const lost = gone.reduce((n, f) => n + before[f]!.assertions, 0);
    notes.push(`Gone since the last run: ${gone.join(", ")}, with ${plural(lost, "assertion")}.`);
  }

  const kept = Object.fromEntries(Object.entries({ ...before, ...now }).filter(([f]) => !gone.includes(f)));
  fs.writeFileSync(recordFile, JSON.stringify({ version: 1, files: kept }), { mode: 0o600 });
  return { assertions: Object.values(now).reduce((n, c) => n + c.assertions, 0), notes };
}
