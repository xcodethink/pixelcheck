/**
 * The budget of a run, `budget_usd`: once the units that ended have cost that
 * much, no other unit starts, and the report says how many did not run. The
 * steps are stood in for and say what they cost; there is no browser.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const unit = vi.hoisted(() => ({ ran: [] as string[], costs: 0.6 }));
vi.mock("../src/handlers/index.js", () => ({
  executeStep: async (step: { id: string; url: string }, ctx: { cost: { value: number } }) => {
    unit.ran.push(new URL(step.url).pathname.slice(1));
    ctx.cost.value += unit.costs;
    return { step_id: step.id, step_type: "visit", status: "pass", duration_ms: 1, retries_used: 0 };
  },
}));
vi.mock("../src/core/agent-component.js", () => ({ requireAgentComponent: async () => class {} }));
vi.mock("../src/core/stagehand-wrapper.js", () => ({
  createStagehandWrapper: async () => ({
    page: { on: () => undefined, off: () => undefined, url: () => "https://shop.example/", screenshot: async () => Buffer.alloc(0) },
    stagehand: {},
    fingerprint: { id: "fp" },
    close: async () => undefined,
    harPath: "/nonexistent/network.har",
  }),
}));

import { renderExplainText, runExplain } from "../src/commands/explain.js";
import { renderJunitXml } from "../src/core/ci-reporters.js";
import { renderPdfHtml } from "../src/core/reporter-pdf.js";
import { writeHtmlReport, writeMarkdownSummary } from "../src/core/reporter.js";
import { AuditRunSchema } from "../src/core/result-schema.js";
import { runAudit } from "../src/core/runner.js";
import { PersonaSchema, ProjectConfigSchema, ScenarioSchema } from "../src/core/types.js";

const persona = PersonaSchema.parse({
  id: "p1",
  display_name: "P1",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "UTC",
  device_class: "desktop",
  payment_tier: "free",
  mental_model: "a visitor",
});
const scenario = (id: string) =>
  ScenarioSchema.parse({ id, name: id, priority: "P1", goal: "g", applies_to: { personas: ["p1"] }, steps: [{ id: "open", type: "visit", url: `https://shop.example/${id}` }] });

let folder: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "run-budget-"));
  unit.ran = [];
});

afterEach(() => {
  fs.rmSync(folder, { recursive: true, force: true });
});

async function run(ids: string[], budget: { config: number; call?: number }, concurrency = 1, personaId = persona.id) {
  const scenarios = ids.map(scenario);
  const { audit } = await runAudit({
    config: ProjectConfigSchema.parse({ project_name: "t", base_url: "https://shop.example", budget_usd: budget.config }),
    budgetUsd: budget.call,
    personas: new Map([[persona.id, persona]]),
    scenarios,
    matrix: scenarios.map((s) => ({ scenario: s, personaId })),
    outputRoot: folder,
    concurrency,
  });
  return audit;
}

describe("the budget of a run", () => {
  it("starts no unit once it is spent, and the report counts the ones left out", async () => {
    const audit = await run(["a", "b", "c", "d"], { config: 1 });
    expect(unit.ran).toEqual(["a", "b"]);
    expect(audit.summary).toMatchObject({ planned: 4, total: 2 });
    expect(audit.summary.total_cost_usd).toBeCloseTo(1.2);
    expect(fs.readFileSync(writeMarkdownSummary(audit, folder), "utf8")).toContain("| Planned | 4 — 2 unit(s) did not run |");
  });

  it("is named as the reason in every report, in the same words", async () => {
    const audit = await run(["a", "b", "c", "d"], { config: 1 });
    const why = "The budget of $1 was spent, so no new unit started. Raise --budget (or budget_usd), or run fewer units with --scenario.";
    const unit = (id: string) => ({ scenario_id: id, scenario_name: id, persona_id: "p1", persona_display_name: "P1", reason: why });
    expect(AuditRunSchema.parse(audit).not_run).toEqual([unit("c"), unit("d")]);
    expect(fs.readFileSync(writeMarkdownSummary(audit, folder), "utf8")).toContain(`\n2 of 4 planned unit(s) did not run. ${why}\n`);
    expect(fs.readFileSync(writeHtmlReport(audit, folder), "utf8")).toContain(`2 of 4 planned unit(s) did not run; the counts above cover the 2 that did. ${why}`);
    expect(renderExplainText(runExplain(undefined, audit))).toContain(`2 of 4 planned unit(s) did not run. ${why}`);
    expect(renderPdfHtml(audit)).toContain("<tr><td>Planned, did not run</td><td>2</td></tr>");
    const junit = renderJunitXml(audit);
    expect(junit).toContain('<testsuites name="t" tests="4" failures="0" skipped="2" errors="0"');
    expect(junit).toContain(
      `  <testsuite name="c" tests="1" failures="0" skipped="1" errors="0" time="0.000" timestamp="${audit.started_at}">\n` +
        `    <testcase classname="c" name="P1" time="0.000">\n      <skipped message="${why}"/>\n    </testcase>\n  </testsuite>`,
    );
  });

  it("is not the reason when a persona is missing", async () => {
    const audit = await run(["a"], { config: 1 }, 1, "nobody");
    expect(audit.not_run).toMatchObject([{ persona_id: "nobody", persona_display_name: "nobody", reason: 'No persona has the id "nobody".' }]);
    expect(fs.readFileSync(writeHtmlReport(audit, folder), "utf8")).toContain('none of the 1 planned unit(s) ran. No persona has the id &quot;nobody&quot;.');
  });

  it("leaves no trace when every unit ran", async () => {
    const audit = await run(["a", "b"], { config: 5 });
    expect(audit).not.toHaveProperty("not_run");
    expect(renderJunitXml(audit)).not.toContain("skipped");
    expect(renderPdfHtml(audit)).not.toContain("did not run");
    expect(runExplain(undefined, audit)).not.toHaveProperty("not_run");
    expect(fs.readFileSync(writeMarkdownSummary(audit, folder), "utf8")).not.toContain("did not run");
  });

  it("is spent when it is reached to the cent", async () => {
    await run(["a", "b"], { config: 0.6 });
    expect(unit.ran).toEqual(["a"]);
  });

  it("is the one the command gives, before the one in the configuration", async () => {
    await run(["a", "b", "c"], { config: 0.1, call: 5 });
    expect(unit.ran).toEqual(["a", "b", "c"]);
    unit.ran = [];
    await run(["a", "b", "c"], { config: 5, call: 0.1 });
    expect(unit.ran).toEqual(["a"]);
  });

  it("lets the units that are already running finish", async () => {
    const audit = await run(["a", "b", "c"], { config: 0.1 }, 2);
    expect(unit.ran.sort()).toEqual(["a", "b"]);
    expect(audit.summary).toMatchObject({ planned: 3, total: 2 });
  });
});
