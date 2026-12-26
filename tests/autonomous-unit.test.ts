/**
 * One autonomous unit through the real runner, agent loop and critic. Only
 * the browser, the steps and the client that would send the model requests
 * are stood in for.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import sharp from "sharp";

const model = vi.hoisted(() => ({ critic: "", planner: null as Error | null }));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async (req: { system?: string; messages: unknown }) => {
        const prompt = JSON.stringify(req.messages);
        let text = model.critic;
        if (String(req.system ?? "").includes("a success criterion is met")) text = `{"met": true}`;
        else if (prompt.includes("## Planned Step")) {
          text = JSON.stringify({ action_type: "act", instruction: "Click Prices", reasoning: "r", confidence: 0.9 });
        } else if (prompt.includes("## Goal")) {
          if (model.planner) throw model.planner;
          text = JSON.stringify({
            reasoning: "plan",
            steps: [{ index: 0, action_type: "act", instruction: "Click Prices", reasoning: "r", targets_criteria: ["c1"] }],
          });
        }
        return { content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 10 } };
      },
    };
  },
}));

const databases = vi.hoisted(() => [] as Database.Database[]);
vi.mock("../src/core/db-migrate.js", async (original) => {
  const actual = await original<typeof import("../src/core/db-migrate.js")>();
  return {
    ...actual,
    openManagedDatabase: (opts: Parameters<typeof actual.openManagedDatabase>[0]) => {
      const db = actual.openManagedDatabase(opts);
      databases.push(db);
      return db;
    },
  };
});

const browser = vi.hoisted(() => ({ png: Buffer.alloc(0) }));
// The browser below stands in for the component too, so the run may go ahead without it.
vi.mock("../src/core/agent-component.js", () => ({ requireAgentComponent: async () => class {} }));
vi.mock("../src/core/stagehand-wrapper.js", () => ({
  createStagehandWrapper: async () => {
    let current = "about:blank";
    return {
      page: {
        goto: async (url: string) => {
          current = url;
          return null;
        },
        url: () => current,
        screenshot: async () => browser.png,
        evaluate: async () => ({}),
        addInitScript: async () => undefined,
        addScriptTag: async () => undefined,
        on: () => undefined,
        off: () => undefined,
        waitForTimeout: async () => undefined,
        viewportSize: () => ({ width: 100, height: 100 }),
      },
      stagehand: {},
      fingerprint: { id: "fp" },
      close: async () => undefined,
      harPath: "/nonexistent/network.har",
    };
  },
}));
vi.mock("../src/core/recorder.js", () => ({
  Recorder: class {
    flushConsoleLog() {}
    async screenshot() {
      return { filepath: "/nonexistent/shot.png", sha256: "" };
    }
    async screenshotSegments() {
      return { thumbnail: browser.png, segments: [browser.png] };
    }
  },
}));
vi.mock("../src/handlers/index.js", () => ({
  executeStep: async (step: { id: string }) => ({
    step_id: step.id,
    step_type: "act",
    status: "pass",
    duration_ms: 1,
    retries_used: 0,
  }),
}));
vi.mock("../src/agent/dom-summary.js", () => ({
  extractDomSummary: async () => ({}),
  formatDomSummary: () => "a page",
}));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: async () => undefined }));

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

const scenario = ScenarioSchema.parse({
  id: "s1",
  name: "s1",
  priority: "P1",
  goal: "Find the prices",
  applies_to: { personas: ["p1"] },
  mode: "autonomous",
  start_url: "https://shop.example/",
  success_criteria: [{ id: "c1", description: "prices are shown", verification: "visual" }],
  agent_config: { max_actions: 4, replan_threshold: 2, max_replans: 1 },
});

let dir: string;

async function audit() {
  const run = await runAudit({
    config: ProjectConfigSchema.parse({ project_name: "t", base_url: "https://shop.example", budget_usd: 10 }),
    personas: new Map([[persona.id, persona]]),
    scenarios: [scenario],
    matrix: [{ scenario, personaId: persona.id }],
    outputRoot: dir,
  });
  return run.audit;
}

function criticSays(issues: Array<{ severity: string; description: string }>): void {
  model.critic = JSON.stringify({
    scores: [{ dimension: "completion", score: 7, justification: "j" }],
    issues: issues.map((i) => ({ ...i, dimension: "completion", recommendation: "r" })),
  });
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "autonomous-unit-"));
  browser.png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).png().toBuffer();
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-not-a-real-key");
  vi.stubEnv("AUDIT_PLAN_CACHE_PATH", path.join(dir, "plan-cache.db"));
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  model.planner = null;
  databases.length = 0;
  criticSays([]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the issues of an autonomous unit", () => {
  it("are listed once: three from the critic are three in the report", async () => {
    criticSays([
      { severity: "high", description: "The prices need two clicks" },
      { severity: "medium", description: "The currency is missing" },
      { severity: "low", description: "The heading is vague" },
    ]);
    const { results, summary } = await audit();
    expect(results[0]!.issues.map((i) => i.description)).toEqual([
      "The prices need two clicks",
      "The currency is missing",
      "The heading is vague",
    ]);
    expect(summary.total_issues).toBe(3);
  });

  it("hold an issue the critic repeats once, as the most severe of the two", async () => {
    criticSays([
      { severity: "low", description: "The currency is missing" },
      { severity: "low", description: "The heading is vague" },
      { severity: "high", description: "The currency is missing" },
    ]);
    const { results } = await audit();
    expect(results[0]!.issues.map((i) => [i.severity, i.description])).toEqual([
      ["high", "The currency is missing"],
      ["low", "The heading is vague"],
    ]);
  });
});

describe("the databases of an autonomous unit", () => {
  it("are all closed after a unit that got as far as a plan", async () => {
    await audit();
    expect(databases.length).toBeGreaterThan(0);
    expect(databases.filter((db) => db.open)).toHaveLength(0);
  });

  it("are all closed after 20 units that ended before there was a plan", async () => {
    model.planner = new Error("the model is overloaded");
    for (let i = 0; i < 20; i++) await audit();
    expect(databases.length).toBeGreaterThanOrEqual(20);
    expect(databases.filter((db) => db.open)).toHaveLength(0);
  }, 30_000);
});
