/**
 * The CI reports with texts a page or a browser wrote: a JUnit file that a
 * CI server can read whatever is in it, and the levels each finding gets.
 */
import { describe, expect, it } from "vitest";
import { renderGithubAnnotations, renderJunitXml, renderSarif } from "../src/core/ci-reporters.js";
import type { AuditRun, Issue, ScenarioRunResult } from "../src/core/types.js";

const issue = (over: Partial<Issue> = {}): Issue => ({
  severity: "high", description: "No label", recommendation: "Add one", dimension: "accessibility", ...over,
}) as Issue;
const unit = (over: Partial<ScenarioRunResult> = {}): ScenarioRunResult => ({
  scenario_id: "signup", scenario_name: "Sign up", persona_id: "us", persona_display_name: "US visitor",
  started_at: "2026-05-01T10:00:00.000Z", finished_at: "2026-05-01T10:00:30.000Z", duration_ms: 30_000,
  status: "fail", fingerprint_id: "f", steps: [], scores: [{ dimension: "completion", score: 4, justification: "" }],
  overall_score: 5, issues: [issue()], artifacts: {}, cost_usd: 0.05, ...over,
}) as ScenarioRunResult;
const audit = (results: ScenarioRunResult[]): AuditRun => ({
  schema_version: "1.2.0", run_id: "r", project_name: "shop", base_url: "https://shop.example",
  started_at: "2026-05-01T10:00:00.000Z", finished_at: "2026-05-01T10:00:30.000Z", duration_ms: 30_000, results,
  summary: { total: results.length, pass: 0, pass_with_issues: 0, fail: results.length, total_cost_usd: 0.05, total_issues: 1, critical_issues: 0 },
  config: {},
}) as unknown as AuditRun;

/** What XML 1.0 allows in a document; a reader refuses the whole file for anything else. */
const NOT_XML = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/u;

describe("the JUnit file", () => {
  it("can be read when a text has colour codes, a null or half a character in it", () => {
    const xml = renderJunitXml(audit([unit({
      persona_display_name: "US \u0000visitor",
      issues: [issue({ description: "Timeout: \u001b[2m- waiting for\u001b[22m the button \ud83d", recommendation: "Say \u0007 so \u{1F600}" })],
    })]));
    expect(xml).not.toMatch(NOT_XML);
    expect(xml).toContain("Timeout: - waiting for the button");
    expect(xml).toContain("US visitor");
    expect(xml).toContain("\u{1F600}");
  });

  it("says that a unit failed also when nothing in particular was found", () => {
    const failed = renderJunitXml(audit([unit({ issues: [], scores: [], overall_score: 0 })]));
    expect(failed).toContain('<failure type="error" message="Audit failed">');
    const warned = renderJunitXml(audit([unit({ issues: [], status: "pass_with_issues" })]));
    expect(warned).toContain('<failure type="warning" message="Audit warned">Score: 5.0 / 10</failure>');
  });
});

describe("the level of a finding", () => {
  const levelOfRule = (severity: Issue["severity"], wcag?: string): unknown => {
    const run = (renderSarif(audit([unit({ issues: [issue({ severity, ...(wcag ? { wcag_criterion: wcag } : {}) } as Partial<Issue>)] })])) as unknown as {
      runs: { tool: { driver: { rules: { id: string; defaultConfiguration: { level: string } }[] } }; results: { level: string }[] }[];
    }).runs[0]!;
    expect(run.results[0]!.level).toBe(run.tool.driver.rules[0]!.defaultConfiguration.level);
    return run.results[0]!.level;
  };

  it.each([["critical", "error"], ["high", "error"], ["medium", "warning"], ["low", "note"]] as const)(
    "%s is shown as %s in the code scanning tab, with a WCAG criterion or without", (severity, level) => {
      expect(levelOfRule(severity)).toBe(level);
      expect(levelOfRule(severity, "1.4.3")).toBe(level);
    },
  );

  it("does not depend on whether the criterion is one that is known", () => {
    expect(levelOfRule("medium", "9.9.9")).toBe("warning");
  });

  it("is an annotation of its own for each finding", () => {
    const lines = renderGithubAnnotations(audit([unit({ issues: [issue({ severity: "low" }), issue({ severity: "critical" })] })]));
    expect(lines.toString()).toMatch(/::notice /);
    expect(lines.toString()).toMatch(/::error /);
  });
});
