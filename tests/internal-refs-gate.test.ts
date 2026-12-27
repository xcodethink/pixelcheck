import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { BANNED, EXEMPT_SELF_TEST, LEFT_FOR_NOW } from "../scripts/check-no-internal-refs.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The gate that keeps internal identifiers out of a public repository, tested
 * against the shapes that actually occur.
 *
 * It had no test, and that is how the gap survived. The header of the script
 * records the same failure once already: the first version banned only the
 * hyphenated forms someone expected, so it reported clean while the real
 * identifiers went past it into a published tarball. It was then fixed for the
 * `R`, `T` and `M` shapes — and still missed `G` and `B`, which is what the
 * repository was actually using. Twenty-two occurrences were sitting in it:
 * test names, a `SECURITY.md` paragraph, two workflow comments, and five
 * comments in `src/`, which matter most because `tsconfig.json` does not set
 * `removeComments` and every source comment compiles into `dist` and ships.
 *
 * A gate written from memory of the naming scheme will keep missing whichever
 * prefix nobody thought of. What this pins is both directions: the shapes in
 * use are caught, and the things that merely look like them are not — because
 * a gate that flags real content trains people to widen the exemption list,
 * and the next real identifier goes through with it.
 */

function offenders(text: string): string[] {
  return BANNED.filter((b) => b.pattern.test(text)).map((b) => b.label);
}

describe("identifiers the gate must catch", () => {
  it.each([
    ["G3", 'describe("observer dashboards (G3)", () => {'],
    ["G4", 'describe("security advisories documentation (G4)", () => {'],
    ["B1", "* B1 fix (v1.0.1): every loadPersonas() call site goes through this"],
    ["B2", " * B2 regression: every URL-taking MCP tool must run the SSRF guard"],
    ["B5", '* personas in its post-scaffold message (B5 fix: was hardcoded "(6)").'],
    ["two at once", 'describe("MCP meta tool: get_last_report (G3 / B3 path sandbox)"'],
  ])("flags %s", (_label, line) => {
    expect(offenders(line)).toContain("internal workstream id");
  });

  it("flags a task id that opens a comment", () => {
    // `T22:` was invisible: the trailing exclusion listed `:` as a second
    // guard against ISO timestamps, on top of the leading one that already
    // handles them. Six were sitting in src/, where comments compile into
    // dist and ship — including one in the recorder, three in the CLI.
    expect(offenders("// T22: replace password / secret / token / api-key field"))
      .toContain("internal task id");
    expect(offenders(" * Also enforces the disk-quota caps from T17:"))
      .toContain("internal task id");
  });

  it("flags an audit attribution, which is how the identifiers actually appear", () => {
    // The form four rounds of prefix-adding never caught. Measured across the
    // repository: 43 occurrences, 34 of them in src/, which compiles into dist
    // and ships. Every hit was genuine.
    for (const line of [
      "// can't complete. Record a critical issue so it fails. (Audit 2026-06-02 E2.)",
      " * stated label. (Audit 2026-06-02 E6/D3-M3.)",
      "/* eslint-disable no-console -- CLI output layer (Audit G2) */",
      "# ESLint was configured but never enforced in CI (Audit 2026-06-02 F3 / D6-H3).",
    ]) {
      expect(offenders(line), line).toContain("audit attribution");
    }
  });

  it.each([
    ["a finding's number", "// Terminal: the page never advanced. (D2-C1)", "audit finding id"],
    ["one of two", "// than risk a wrong value (D2-M5/D3-M1).", "audit finding id"],
    ["a letter and digit in brackets", 'it("does not let a missing verdict inflate the score (E6)", () => {', "bracketed id"],
    ["with words after it", " * Why this exists (F4 follow-up to ADR-032):", "bracketed id"],
    ["with an explanation", " * Tests for home-dir.ts (E1 - deprecation cycle).", "bracketed id"],
    ["a number for a tool", " * `see` primitive (N-1), one-shot navigation snapshot.", "tool number"],
    ["a range of them", "the new N-1~N-4 primitives", "tool number"],
    ["a task id with a letter", "fixture for T7d trends", "internal task id"],
    ["a task id that ends a sentence", "// content from the audited page. T22.", "internal task id"],
    ["a planned pull request", "/** Visual scoring (PR-D / ADR-034). */", "planned pull request"],
    ["a planning phase", "diagnostics (ADR-034 / Phase 0)", "planning phase"],
  ])("flags %s", (_label, line, label) => {
    expect(offenders(line)).toContain(label);
  });

  it("still flags the shapes it already knew about", () => {
    // The G/B pattern was added alongside these; a mistake in it must not
    // quietly disable the others.
    expect(offenders("T22 covers this")).toContain("internal task id");
    expect(offenders("R36 in the register")).toContain("risk id");
    expect(offenders("landed in M9-4")).toContain("milestone label");
    expect(offenders("Wave 3 shipped it")).toContain("iteration label");
  });
});

describe("things that only look like identifiers", () => {
  it("does not flag B64, which means base64", () => {
    // Measured: with the digit count left at `\d{1,2}` this matched the
    // literal `B64` in a vision test. Widening a gate until it flags real
    // content, then editing the content to quieten it, is the wrong way
    // round — so the pattern narrowed instead.
    expect(offenders('await p.vision("B64", "describe", {')).not.toContain(
      "internal workstream id",
    );
  });

  it("does not flag B2B", () => {
    expect(offenders("the B2B checkout flow")).not.toContain("internal workstream id");
  });

  it("does not flag a hex colour", () => {
    expect(offenders("background: #B3D9FF;")).not.toContain("internal workstream id");
  });

  it("does not flag a word ending in G or B", () => {
    expect(offenders("the SVG2 spec")).not.toContain("internal workstream id");
    expect(offenders("in debug2 mode")).not.toContain("internal workstream id");
  });

  it("leaves ADR numbers alone — they are public and meant to be cited", () => {
    expect(offenders("see ADR-004 for the reasoning")).toEqual([]);
  });

  it("leaves an ISO timestamp alone", () => {
    // The date/time separator would otherwise read as task T04, which is in
    // every release record.
    expect(offenders("2026-07-29T04:43:43Z")).toEqual([]);
  });

  it("leaves a timestamp assembled by interpolation alone", () => {
    // Here the `T` follows `}`, not a digit, so the leading exclusion does
    // not help. What separates the two is what comes after: a task id is
    // followed by prose, a clock time by more digits.
    expect(offenders('`2026-04-${String(i)}T12:00:00Z`')).toEqual([]);
    expect(offenders("duration T5:30 elapsed")).toEqual([]);
  });

  it("does not flag the tokens that only look like identifiers in bulk", () => {
    // Matching the token shape instead of the attribution was tried and
    // rejected on the numbers: `[A-Z]` plus one or two digits matches 57
    // distinct tokens in this repository, and the great majority are real
    // content. These are the ones that would have been flagged.
    for (const line of [
      "priority: P0",
      "an H1 heading",
      "the L2 cache layer",
      "printed on A4",
      "decoded from B64",
      "running under X11",
      "screen_class: S24",
      "a PDF page (A4, 12pt body)",
      "linear sRGB to CIE XYZ (D65)",
      "(ES5/6, no imports)",
      "the v1.0.1 entry (P1 fix)",
      "WCAG SC 1.4.3 and A01:2021",
      "a branch named PR-1234",
      "running on a t3.medium or a T3.medium",
      "Phase 1: network idle",
      "keep the last N - 1 results",
    ]) {
      expect(offenders(line), line).toEqual([]);
    }
  });

  it("does not flag the word audit on its own", () => {
    // "audit" is this product's subject matter and appears constantly.
    expect(offenders("Run the audit and read the report")).toEqual([]);
    expect(offenders("(Audit results are written to reports/)")).toEqual([]);
  });

  it("leaves CVE and version identifiers alone", () => {
    expect(offenders("CVE-2026-1234 affects v1.4.4")).toEqual([]);
  });
});

describe("the repository itself", () => {
  it("has no pattern that matches the empty string", () => {
    // A pattern that matches everything would make the gate report every file
    // and be switched off, which is worse than the gap it was meant to close.
    for (const b of BANNED) expect(b.pattern.test("")).toBe(false);
  });

  it("exempts exactly this file, and nothing else", () => {
    // This file has to contain the identifiers it tests for, so the gate
    // skips it. That is a hole, and a hole that grows stops being a gate —
    // hence an exact path rather than a prefix, and this assertion on the
    // length. A second entry here needs its own reason.
    expect(EXEMPT_SELF_TEST).toEqual(["tests/internal-refs-gate.test.ts"]);
    // Entries that were left because another change is working in the file go
    // as soon as the file is clean.
    for (const [file, labels] of Object.entries(LEFT_FOR_NOW)) {
      const text = fs.readFileSync(path.join(REPO, file), "utf8").split("\n");
      const found = new Set(text.flatMap((line) => offenders(line)));
      expect([...found].sort(), file).toEqual([...labels].sort());
    }
  });

  it("gives every rule a replacement to use instead", () => {
    // Being told a name is banned without being told what to write is how the
    // banned name ends up in the exemption list.
    for (const b of BANNED) expect(b.instead.length).toBeGreaterThan(0);
  });
});
