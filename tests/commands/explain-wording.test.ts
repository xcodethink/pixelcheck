/** The words `pixelcheck explain` finds for each kind of issue, and where it looks for a report. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { findLatestReport, renderExplainText, runExplain } from "../../src/commands/explain.js";
import type { AuditRun, Issue } from "../../src/core/types.js";

const audit = (...issues: Array<Partial<Issue>>): AuditRun =>
  ({
    run_id: "r1",
    results: [{ scenario_id: "checkout", persona_id: "ann", issues: issues.map((i) => ({ severity: "medium", description: "x", ...i })) }],
  }) as unknown as AuditRun;
const explained = (issue: Partial<Issue>) => runExplain("0", audit(issue)).matched_issues[0];

describe("why an issue matters", () => {
  it("says how binding the level of a WCAG criterion is", () => {
    expect(explained({ wcag_criterion: "1.1.1" }).why_it_matters).toContain("Level A conformance is the minimum baseline.");
    expect(explained({ wcag_criterion: "1.4.3" }).why_it_matters).toContain("Level AA conformance is the standard compliance target");
    expect(explained({ wcag_criterion: "1.4.6" }).why_it_matters).toContain("Level AAA conformance is an aspirational target.");
  });

  it("names a criterion that is not in the list, with the level the report gave or none", () => {
    expect(explained({ wcag_criterion: "9.9.9", wcag_level: "AA" }).why_it_matters).toContain("WCAG criterion 9.9.9 (Level AA).");
    const unknown = explained({ wcag_criterion: "9.9.9" });
    expect(unknown.why_it_matters).toContain("WCAG criterion 9.9.9 (Level unknown).");
    expect(unknown.wcag_url).toBeUndefined();
  });

  it("has a reason of its own for accessibility, translation and a changed look", () => {
    expect(explained({ dimension: "accessibility" }).why_it_matters).toContain("legal risk");
    expect(explained({ dimension: "localization" }).why_it_matters).toContain("Untranslated strings");
    expect(explained({ dimension: "visual_regression" }).why_it_matters).toContain("Review the diff image");
  });

  it("says where to look when the report has no advice", () => {
    expect(explained({}).how_to_fix).toMatch(/^Review the audit report/);
  });
});

describe("the text of an explanation", () => {
  it("ends each sentence with one full stop", () => {
    const text = renderExplainText(runExplain("0", audit({ wcag_criterion: "1.4.3" }, { dimension: undefined })));
    expect(text.filter((line) => /\.\.$/.test(line))).toEqual([]);
    expect(text).toContain("    Schedule for near-term improvement.");
    expect(text.join("\n")).toContain("Dimension: n/a");
  });
});

describe("the report it explains when none is named", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "explain-")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const report = (file: string, when: number): string => {
    const full = path.join(dir, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "{}");
    fs.utimesSync(full, when, when);
    return full;
  };

  it("is the newest of the project's reports and of PixelCheck's own folder", () => {
    vi.spyOn(process, "cwd").mockReturnValue(path.join(dir, "project"));
    vi.stubEnv("PIXELCHECK_HOME", path.join(dir, "home"));
    expect(findLatestReport()).toBeNull();
    report("project/reports/a/audit.json", 1_000);
    const newest = report("home/run/audit.json", 2_000);
    expect(findLatestReport()).toBe(newest);
  });

  it("can lie in the folder itself", () => {
    const flat = report("reports/audit.json", 1_000);
    expect(findLatestReport([path.join(dir, "reports"), path.join(dir, "missing")])).toBe(flat);
  });

  it("passes over a folder that cannot be listed", () => {
    fs.writeFileSync(path.join(dir, "file"), "");
    expect(findLatestReport([path.join(dir, "file")])).toBeNull();
  });
});
