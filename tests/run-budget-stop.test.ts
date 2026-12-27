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

import { writeMarkdownSummary } from "../src/core/reporter.js";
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

async function run(ids: string[], budget: { config: number; call?: number }, concurrency = 1) {
  const scenarios = ids.map(scenario);
  const { audit } = await runAudit({
    config: ProjectConfigSchema.parse({ project_name: "t", base_url: "https://shop.example", budget_usd: budget.config }),
    budgetUsd: budget.call,
    personas: new Map([[persona.id, persona]]),
    scenarios,
    matrix: scenarios.map((s) => ({ scenario: s, personaId: persona.id })),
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
