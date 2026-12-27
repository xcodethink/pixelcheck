/**
 * A unit fails or passes with issues because of a step, and no issue says
 * so: every report names the step and the reason, in the same words.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { renderExplainText, runExplain } from "../src/commands/explain.js";
import { renderGithubAnnotations, renderSarif, writeGithubAnnotationsReport, writeJunitXmlReport, writeSarifReport } from "../src/core/ci-reporters.js";
import { writeHtmlReport, writeMarkdownSummary } from "../src/core/reporter.js";
import { renderPdfHtml } from "../src/core/reporter-pdf.js";
import { writeSpaReport } from "../src/core/reporter-spa.js";
import { failedStepLines, stepProblems } from "../src/core/step-problems.js";
import { ProjectConfigSchema, type AuditRun, type Issue, type ScenarioRunResult, type StepResult } from "../src/core/types.js";

const step = (over: Partial<StepResult>): StepResult => ({ step_id: "prices", step_type: "assert_dom", status: "fail", duration_ms: 1, retries_used: 0, ...over });
const issue = (over: Partial<Issue>): Issue => ({ severity: "medium", description: "The footer is grey", recommendation: "Make it darker", ...over });

function unit(steps: StepResult[], issues: Issue[] = [], status: ScenarioRunResult["status"] = "fail"): ScenarioRunResult {
  return {
    scenario_id: "shop", scenario_name: "Shop", persona_id: "ann", persona_display_name: "Ann",
    started_at: "2026-01-01T00:00:00.000Z", finished_at: "2026-01-01T00:00:01.000Z", duration_ms: 1000,
    status, fingerprint_id: "fp", steps, scores: [], overall_score: 0, issues, artifacts: {}, cost_usd: 0,
  };
}
function audit(...results: ScenarioRunResult[]): AuditRun {
  const having = (s: string) => results.filter((r) => r.status === s).length;
  return {
    schema_version: "1.0.0", run_id: "2026-01-01_000000_manual", project_name: "shop", base_url: "https://shop.example",
    started_at: "2026-01-01T00:00:00.000Z", finished_at: "2026-01-01T00:00:01.000Z", duration_ms: 1000, results,
    summary: {
      planned: results.length, total: results.length, pass: having("pass"), pass_with_issues: having("pass_with_issues"), fail: having("fail"),
      total_cost_usd: 0, total_issues: results.flatMap((r) => r.issues).length, critical_issues: 0,
    },
    redact_patterns: ["hunter2"],
    config: ProjectConfigSchema.parse({ project_name: "shop", base_url: "https://shop.example" }),
  };
}
const texts = (r: ScenarioRunResult) => stepProblems(r).map((p) => p.text);

describe("the steps that kept a unit from passing", () => {
  it("are named with their type and the reason", () => {
    const steps = [step({ step_id: "open", status: "pass" }), step({ error: "assert_dom failed: expected count 10, got 2" }), step({ step_id: "wait", step_type: "wait_for", status: "warn", error: "Timeout" }), step({ status: "skip" })];
    expect(texts(unit(steps))).toEqual(['Step "prices" (assert_dom): assert_dom failed: expected count 10, got 2', 'Step "wait" (wait_for): Timeout']);
  });

  it("have a reason also when the step recorded no error of its own", () => {
    const scores = [{ dimension: "trust", score: 8, justification: "" }, { dimension: "polish", score: 3, justification: "" }];
    expect(texts(unit([
      step({ step_type: "assert_a11y", output: { error: "axe-core failed: no page" } }),
      step({ step_type: "assert_visual", output: { scores } }),
      step({ step_type: "screenshot", output: { diff: { regression: true, diffPixels: 500 } } }),
      step({ step_type: "custom", output: "text" }),
    ])).map((t) => t.split("): ")[1])).toEqual([
      "axe-core failed: no page",
      "its lowest score is 3.0 / 10 (polish)",
      "its picture differs from the baseline by 500 pixels",
      "no reason was recorded",
    ]);
  });

  it("are left out when an issue of the step says why", () => {
    expect(texts(unit([step({ step_type: "assert_a11y" })], [issue({ step_id: "prices" })]))).toEqual([]);
    expect(texts(unit([step({ error: "Timeout" })], [issue({ step_id: "prices" })]))).toHaveLength(1);
  });

  it("are one short line, without terminal colours and the browser's call log", () => {
    const [text] = texts(unit([step({ error: "locator.click: \u001b[31mTimeout\u001b[0m\n  30000ms\u0007 exceeded\nCall log:\n  - waiting" })]));
    expect(text).toBe('Step "prices" (assert_dom): locator.click: Timeout 30000ms exceeded');
    expect(texts(unit([step({ error: "x".repeat(5000) })]))[0]!.length).toBeLessThan(350);
  });
});

describe("a failed step without an issue", () => {
  const error = 'expected text to contain "a", got "<img src=x> hunter2 | & done"';
  const run = audit(unit([step({ error })]), unit([step({ step_id: "wait", status: "warn", error: "Timeout" })], [], "pass_with_issues"));
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-problems-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const read = (write: (a: AuditRun, dir: string) => string) => fs.readFileSync(write(run, dir), "utf8");
  const named = 'Step &quot;prices&quot; (assert_dom): expected text to contain &quot;a&quot;, got &quot;&lt;img src=x&gt;';

  it("is in junit.xml, escaped and redacted", () => {
    const xml = read(writeJunitXmlReport);
    expect(xml).toContain(`<failure type="error" message="${named}`);
    expect(xml).toContain('<failure type="warning" message="Step &quot;wait&quot; (assert_dom): Timeout">');
    expect(xml).not.toMatch(/Audit (failed|warned)|hunter2|<img/);
  });

  it("is in summary.md, escaped and redacted", () => {
    const md = read(writeMarkdownSummary);
    expect(md).toContain('**Steps that did not pass:**\n- [FAIL] Step "prices" (assert_dom): expected text');
    expect(md).toContain('- [WARN] Step "wait" (assert_dom): Timeout');
    expect(md).toContain("\\| & done");
    expect(md).not.toContain("hunter2");
  });

  it("is in the PDF, which no longer says that nothing was found", () => {
    const html = renderPdfHtml(run);
    expect(html.split(named).length - 1).toBe(2); // the findings and the unit
    expect(html).toContain("Steps that did not pass");
    expect(html).not.toMatch(/No issues (found|raised)|hunter2|<img src=x/);
    expect(renderPdfHtml(run, { locale: "de" })).toContain("Nicht bestandene Schritte");
  });

  it("is a finding in audit.sarif, known again when its text changes", () => {
    const [failed, warned] = JSON.parse(read(writeSarifReport)).runs[0].results;
    expect(failed).toMatchObject({ ruleId: "audit/failed-step", level: "error", properties: { severity: "high" } });
    expect(failed.message.text).toContain('Step "prices" (assert_dom): expected text');
    expect(warned.level).toBe("warning");
    const other = renderSarif(audit(unit([step({ error: "got something else" })]))).runs[0]!.results[0]!;
    expect(other.partialFingerprints).toEqual(failed.partialFingerprints);
    expect(warned.partialFingerprints).not.toEqual(failed.partialFingerprints);
  });

  it("is an annotation on GitHub", () => {
    const [failed, warned] = read(writeGithubAnnotationsReport).split("\n");
    expect(failed).toMatch(/^::error file=audit\/shop\/ann,title=.*::Step "prices" \(assert_dom\)%3A expected/);
    expect(warned).toMatch(/^::warning /);
    expect(renderGithubAnnotations(audit(unit([], [], "pass")))).toEqual([]);
  });

  it("is in both HTML reports, also when only its output says why", () => {
    const silent = audit(unit([step({ step_type: "assert_a11y", output: { error: "axe-core failed: <b>no page</b>" } })]));
    expect(fs.readFileSync(writeHtmlReport(silent, dir), "utf8")).toContain("axe-core failed: &lt;b&gt;no page&lt;/b&gt;</li>");
    // The interactive report gets it as data, which its script escapes.
    expect(fs.readFileSync(writeSpaReport(silent, dir), "utf8")).toMatch(/"why":"axe-core failed: /);
  });

  it("is in the summary on the terminal, redacted, ten at most", () => {
    const lines = failedStepLines(run);
    expect(lines[0]).toMatch(/^\[FAIL\] shop × ann: Step "prices" \(assert_dom\): expected text/);
    expect(lines[1]).toBe('[WARN] shop × ann: Step "wait" (assert_dom): Timeout');
    expect(lines.join()).not.toContain("hunter2");
    const many = failedStepLines(audit(unit(Array.from({ length: 13 }, () => step({ error: "Timeout" })))));
    expect(many).toHaveLength(11);
    expect(many[10]).toBe("and 3 more, listed in the report");
  });

  it("is in `pixelcheck explain`, as text and as JSON", () => {
    const result = runExplain("0", run);
    expect(result.failed_steps).toEqual([
      { scenario_id: "shop", persona_id: "ann", step_id: "prices", step_type: "assert_dom", status: "fail", reason: error },
      { scenario_id: "shop", persona_id: "ann", step_id: "wait", step_type: "assert_dom", status: "warn", reason: "Timeout" },
    ]);
    const text = renderExplainText(result).join("\n");
    expect(text).toContain('[FAIL] Step "prices" (assert_dom): expected text');
    expect(text).not.toContain("No issues found");
  });
});

it("a critical issue comes before a failed step in junit.xml, a failed step before any other issue", () => {
  const message = (issues: Issue[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-problems-"));
    try {
      return /message="([^"]*)">([^<]*)/.exec(fs.readFileSync(writeJunitXmlReport(audit(unit([step({ error: "Timeout" })], issues)), dir), "utf8"))!;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  expect(message([issue({ severity: "critical", description: "The page is empty" })])[1]).toBe("[CRITICAL] The page is empty");
  const [, summary, detail] = message([issue({})]);
  expect(summary).toContain("Timeout");
  expect(detail).toContain("1. [MEDIUM] The footer is grey");
  expect(detail).toContain("2. Step &quot;prices&quot; (assert_dom): Timeout");
});
