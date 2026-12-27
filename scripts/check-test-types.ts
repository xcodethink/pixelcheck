#!/usr/bin/env tsx
/**
 * Type-check the test code against a per-file ratchet.
 *
 * Why this exists: `tsconfig.json` covers `src/` and `tsconfig.scripts.json`
 * covers `scripts/`, but nothing type-checked `tests/`. vitest strips types
 * without checking them, so a test can hand the code under test a fake object
 * that no longer matches the interface it stands in for, and keep passing
 * while it no longer tests the real shape. When this check was added, the
 * test code had 112 type errors in 40 files.
 *
 * Excluding those files would not stop new errors from being added to them,
 * so each file's current error count is recorded in
 * `tests/typecheck-baseline.json`, and the check fails when:
 *   - a file has more errors than its baseline. A file that is not listed has
 *     a baseline of 0, so every new test file must be clean;
 *   - a file has fewer errors than its baseline. The fix is real, so the
 *     baseline goes down in the same change
 *     (`npm run typecheck:tests -- --update`), and the count cannot drift
 *     back up later;
 *   - tsc reports an error that belongs to no file (a configuration error).
 *
 * `--update` only lowers counts and drops files that are now clean. It never
 * raises a count or adds a file: that takes a hand edit, seen in review.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isEntryPoint } from "../src/core/entry-point.js";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
const BASELINE_PATH = path.join(REPO_ROOT, "tests", "typecheck-baseline.json");
const TSCONFIG = "tsconfig.tests.json";

/** Error count per file, keyed by repository-relative path with `/`. */
export type Counts = Record<string, number>;

export interface ParsedOutput {
  counts: Counts;
  /** Error lines that name no file, such as a bad tsconfig. */
  unattributed: string[];
}

const ERROR_LINE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): /;

/** Count tsc `--pretty false` errors per file. */
export function parseTscOutput(output: string, root: string = REPO_ROOT): ParsedOutput {
  const counts: Counts = {};
  const unattributed: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = ERROR_LINE.exec(line);
    if (m) {
      const rel = path.relative(root, path.resolve(root, m[1])).split(path.sep).join("/");
      counts[rel] = (counts[rel] ?? 0) + 1;
    } else if (/\berror TS\d+:/.test(line)) {
      unattributed.push(line.trim());
    }
  }
  return { counts, unattributed };
}

export interface CountChange {
  file: string;
  baseline: number;
  actual: number;
}

export interface Comparison {
  /** Files with more errors than their baseline (fails). */
  over: CountChange[];
  /** Files with fewer errors than their baseline (fails until the baseline is lowered). */
  under: CountChange[];
}

export function compareToBaseline(actual: Counts, baseline: Counts): Comparison {
  const over: CountChange[] = [];
  const under: CountChange[] = [];
  const files = [...new Set([...Object.keys(actual), ...Object.keys(baseline)])].sort();
  for (const file of files) {
    const a = actual[file] ?? 0;
    const b = baseline[file] ?? 0;
    if (a > b) over.push({ file, baseline: b, actual: a });
    else if (a < b) under.push({ file, baseline: b, actual: a });
  }
  return { over, under };
}

/**
 * The baseline with each count lowered to the actual one and clean files
 * removed. Never raises a count and never adds a file.
 */
export function lowerBaseline(actual: Counts, baseline: Counts): Counts {
  const out: Counts = {};
  for (const file of Object.keys(baseline).sort()) {
    const lowered = Math.min(baseline[file], actual[file] ?? 0);
    if (lowered > 0) out[file] = lowered;
  }
  return out;
}

function readBaseline(): Counts {
  const raw = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf-8")) as { files?: Counts };
  return raw.files ?? {};
}

function writeBaseline(files: Counts): void {
  const total = Object.values(files).reduce((s, n) => s + n, 0);
  const body = {
    note:
      "Type errors per test file, checked by scripts/check-test-types.ts. Counts may only go down; " +
      "lower them with `npm run typecheck:tests -- --update` when you fix errors. New files must have none.",
    total,
    files,
  };
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(body, null, 2)}\n`);
}

function runTsc(): string {
  const require = createRequire(import.meta.url);
  const tscBin = require.resolve("typescript/bin/tsc");
  const r = spawnSync(process.execPath, [tscBin, "--noEmit", "-p", TSCONFIG, "--pretty", "false"], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  return `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
}

const err = (line: string): void => {
  process.stderr.write(`${line}\n`);
};
const out = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

function main(): void {
  const update = process.argv.includes("--update");
  const output = runTsc();
  const { counts, unattributed } = parseTscOutput(output);
  if (unattributed.length > 0) {
    err("test type check: tsc reported errors that belong to no file:");
    for (const line of unattributed) err(`  ${line}`);
    process.exit(1);
  }

  const baseline = readBaseline();
  const { over, under } = compareToBaseline(counts, baseline);
  const linesFor = (file: string) =>
    output.split(/\r?\n/).filter((l) => {
      const m = ERROR_LINE.exec(l);
      return m !== null && path.relative(REPO_ROOT, path.resolve(REPO_ROOT, m[1])).split(path.sep).join("/") === file;
    });

  if (over.length > 0) {
    err("test type check: new type errors in test code.");
    for (const c of over) {
      err(`\n${c.file}: ${c.actual} error(s), baseline ${c.baseline}`);
      for (const l of linesFor(c.file)) err(`  ${l}`);
    }
    err(
      "\nFix them. A fake object that does not match the real interface no longer tests the real shape.",
    );
    process.exit(1);
  }

  if (update) {
    writeBaseline(lowerBaseline(counts, baseline));
    const total = Object.values(counts).reduce((s, n) => s + n, 0);
    out(`test type check: baseline updated (${total} errors in ${Object.keys(counts).length} files)`);
    return;
  }

  if (under.length > 0) {
    err("test type check: fewer type errors than the baseline records. Lower the baseline:");
    for (const c of under) err(`  ${c.file}: ${c.actual} error(s), baseline ${c.baseline}`);
    err("\nRun `npm run typecheck:tests -- --update` and commit tests/typecheck-baseline.json.");
    process.exit(1);
  }

  const total = Object.values(counts).reduce((s, n) => s + n, 0);
  out(
    `test type check: ok (${total} known errors in ${Object.keys(counts).length} files, none new)`,
  );
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
