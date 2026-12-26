/**
 * What a model is told about addresses. A start URL often carries a
 * credential (a preview token, a magic link), and the page an agent is on
 * keeps it. The browser needs the real address; the model does not.
 *
 * The planner, the navigator and the critic are the real ones; only the
 * client that would send their requests is replaced, and it keeps every
 * request.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({
  requests: [] as Array<{ system?: string; messages: Array<{ content: unknown }> }>,
  reply: (_prompt: string, _system: string): string => "{}",
}));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = {
      create: async (req: { system?: string; messages: Array<{ content: unknown }> }) => {
        sent.requests.push(req);
        const text = sent.reply(JSON.stringify(req.messages), String(req.system ?? ""));
        return { content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 10 } };
      },
    };
  },
}));

const steps = vi.hoisted(() => ({ run: vi.fn() }));

vi.mock("../src/handlers/index.js", async (original) => ({
  ...(await original<typeof import("../src/handlers/index.js")>()),
  executeStep: steps.run,
}));
vi.mock("../src/agent/dom-summary.js", () => ({
  extractDomSummary: async () => ({}),
  formatDomSummary: () => "a page",
}));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: async () => undefined }));

import { runAutonomousLoop } from "../src/agent/agent-loop.js";
import { AgentEventBus } from "../src/agent/events.js";
import { buildDiagnoseUserPrompt } from "../src/core/primitives/diagnose.js";
import { urlForModel, textForModel, visitFromModel } from "../src/core/model-text.js";
import { _resetInterpolatedEnvKeysForTests, fillStartUrl } from "../src/core/scenario.js";
import { PersonaSchema, ProjectConfigSchema, ScenarioSchema, type Scenario } from "../src/core/types.js";

const TOKEN = "tk-7Qm2vXr9LpW4";
const ENV_NAME = "PC_TEST_PREVIEW_PASS";
const ENV_VALUE = "open sesame/42+x";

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

function scenarioWith(startUrl: string): Scenario {
  return ScenarioSchema.parse({
    id: "s1",
    name: "s1",
    priority: "P1",
    goal: `Look around ${startUrl} as a visitor`,
    applies_to: { personas: ["p1"] },
    mode: "autonomous",
    start_url: startUrl,
    success_criteria: [{ id: "c1", description: `${startUrl} shows prices`, verification: "visual" }],
    agent_config: { max_actions: 12, replan_threshold: 2, max_replans: 1 },
  });
}

function pageAt(start: string) {
  let current = "about:blank";
  const opened: string[] = [];
  const page = {
    goto: vi.fn(async (url: string) => {
      opened.push(url);
      current = url;
      return null;
    }),
    url: () => current,
    screenshot: async () => Buffer.from([1]),
    evaluate: async () => ({}),
    addInitScript: async () => undefined,
    addScriptTag: async () => undefined,
    on: () => undefined,
    off: () => undefined,
    waitForTimeout: async () => undefined,
    viewportSize: () => ({ width: 100, height: 100 }),
  };
  return { page, opened, start };
}

/** One run whose first action works and the rest fail, so every kind of question is asked. */
async function runLoop(scenario: Scenario): Promise<{ opened: string[]; asked: string }> {
  const { page, opened } = pageAt(scenario.start_url!);
  const { default: sharp } = await import("sharp");
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "white" } }).png().toBuffer();
  await runAutonomousLoop({
    config: ProjectConfigSchema.parse({ project_name: "t", base_url: "https://shop.example", budget_usd: 10, cost_mode: "max", agent: { criteria_check_interval: 1 } }),
    persona,
    scenario,
    page: page as never,
    stagehand: {} as never,
    recorder: { screenshotSegments: async () => ({ thumbnail: png, segments: [png] }) } as never,
    eventBus: new AgentEventBus("t"),
    cost: { value: 0 },
    stripeSecrets: {},
  });
  return { opened, asked: JSON.stringify(sent.requests) };
}

beforeEach(() => {
  vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-not-a-real-key");
  vi.stubEnv("AUDIT_PLAN_CACHE_DISABLED", "1");
  vi.stubEnv("AUDIT_MEMORY_DISABLED", "1");
  sent.requests.length = 0;
  sent.reply = (prompt, system) => {
    if (system.includes("a success criterion is met")) return `{"met": false}`;
    if (prompt.includes("## Failed Step")) return `{"kind":"escalate","reason":"no"}`;
    if (prompt.includes("## Planned Step")) {
      return JSON.stringify({ action_type: "act", instruction: `Click Prices ${sent.requests.length}`, reasoning: "r", confidence: 0.9 });
    }
    if (prompt.includes("## Goal")) {
      return JSON.stringify({
        reasoning: "plan",
        steps: [0, 1].map((index) => ({ index, action_type: "act", instruction: "Click Prices", reasoning: "r", targets_criteria: ["c1"] })),
      });
    }
    return `{"scores":[],"issues":[]}`;
  };
  steps.run.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetInterpolatedEnvKeysForTests();
});

describe("a start URL that carries a credential", () => {
  it("opens as written, and no request to the model holds the credential", async () => {
    const start = `https://shop.example/start?token=${TOKEN}&view=list`;
    steps.run.mockResolvedValueOnce({ step_id: "auto-0", type: "act", status: "pass", duration_ms: 1 });
    steps.run.mockImplementation(async (step: { id: string }) => ({
      step_id: step.id,
      type: "act",
      status: "fail",
      duration_ms: 1,
      error: `page.goto: Timeout 30000ms exceeded navigating to "${start}"`,
    }));

    const { opened, asked } = await runLoop(scenarioWith(start));

    expect(opened[0]).toBe(start);
    // Each kind of request was made, or the count below proves nothing.
    expect(asked).toContain("## Planned Step");
    expect(asked).toContain("## Failure Reason");
    expect(asked).toContain("## Previously Failed Plans");
    expect(asked).toContain("The user is attempting");
    expect(asked).toContain("Is this criterion met?");
    expect(asked).toContain("view=list");
    expect(asked.split(TOKEN).length - 1).toBe(0);
  });

  it("holds for a value filled from the environment under any parameter name", async () => {
    vi.stubEnv(ENV_NAME, ENV_VALUE);
    const scenario = fillStartUrl(scenarioWith(`https://shop.example/start?view=\${env.${ENV_NAME}}`));
    steps.run.mockImplementation(async (step: { id: string }) => ({ step_id: step.id, type: "act", status: "fail", duration_ms: 1, error: "no such button" }));

    const { asked } = await runLoop(scenario);

    expect(asked).toContain("https://shop.example/start?view=");
    for (const form of [ENV_VALUE, encodeURIComponent(ENV_VALUE), "open%20sesame/42+x"]) {
      expect(asked.split(form).length - 1).toBe(0);
    }
  });
});

describe("diagnose", () => {
  it("shows its model the page's address without the credential", () => {
    const prompt = buildDiagnoseUserPrompt({
      urlFinal: `https://shop.example/start?token=${TOKEN}&view=list`,
      title: "Shop",
      diagnosticsBlock: "",
    });
    expect(prompt).toContain("view=list");
    expect(prompt).not.toContain(TOKEN);
  });
});

describe("urlForModel and textForModel", () => {
  it("leave an ordinary address as it is", () => {
    expect(urlForModel("https://shop.example/a?q=red+shoes#top")).toBe("https://shop.example/a?q=red+shoes#top");
    expect(textForModel("Open https://shop.example/a?q=1, then stop.")).toBe("Open https://shop.example/a?q=1, then stop.");
  });

  it("keep the site's address when the whole address came from the environment", () => {
    vi.stubEnv(ENV_NAME, "https://staging.shop.example");
    const { start_url } = fillStartUrl(scenarioWith(`\${env.${ENV_NAME}}/cart`));
    expect(urlForModel(start_url!)).toBe("https://staging.shop.example/cart");
  });
});

describe("a visit the model writes from the address it was shown", () => {
  const start = `https://shop.example/start?token=${TOKEN}`;

  it("goes back to the real start URL", () => {
    expect(visitFromModel(urlForModel(start), start)).toBe(start);
  });

  it("is otherwise left as the model wrote it", () => {
    expect(visitFromModel("https://shop.example/other", start)).toBe("https://shop.example/other");
    expect(visitFromModel("https://shop.example/start?token=guess", start)).toBe("https://shop.example/start?token=guess");
    expect(visitFromModel("https://shop.example/x", undefined)).toBe("https://shop.example/x");
  });
});
