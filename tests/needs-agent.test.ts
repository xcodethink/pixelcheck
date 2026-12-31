/**
 * Which runs need the natural-language component (src/core/needs-agent.ts),
 * and what a run that does not need it gets (src/core/stagehand-wrapper.ts).
 *
 * The decision has to be made before the browser starts, because the
 * component can only attach through a debugging port chosen at launch. A run
 * that does not need it opens no such port.
 *
 * Playwright and Stagehand are stand-ins here; the same runs in a real
 * browser are in tests/integration/scripted-without-agent.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Loaded here, and not within the time limit of the first test that needs it.
import "playwright-core";

import { ScenarioSchema, StepSchema, type Persona, type Scenario, type Step } from "../src/core/types.js";

const seen = vi.hoisted(() => ({
  args: [] as string[],
  attached: 0,
  closed: 0,
  installed: true,
  onLaunch: undefined as (() => void) | undefined,
}));

vi.mock("playwright", () => {
  const page = { video: () => null };
  const context = { pages: () => [page], close: async () => undefined };
  return {
    chromium: {
      launch: async (opts: { args: string[] }) => {
        seen.args = opts.args;
        seen.onLaunch?.();
        return {
          newContext: async () => context,
          close: async () => {
            seen.closed++;
          },
        };
      },
    },
  };
});

vi.mock("@browserbasehq/stagehand", () => {
  class Stagehand {
    async init(): Promise<void> {
      seen.attached++;
    }
    async close(): Promise<void> {}
    async act(): Promise<unknown> {
      return { success: true };
    }
    get metrics() {
      return Promise.resolve({});
    }
  }
  return {
    get Stagehand() {
      return seen.installed ? Stagehand : undefined;
    },
  };
});

const logged = vi.hoisted(() => [] as string[]);
vi.mock("../src/core/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/logger.js")>();
  return {
    ...actual,
    getLogger: (name: string) => {
      const log = actual.getLogger(name);
      const info = log.info.bind(log) as (...args: unknown[]) => void;
      log.info = ((...args: unknown[]) => {
        logged.push(String(args.at(-1)));
        info(...args);
      }) as typeof log.info;
      return log;
    },
  };
});

import { agentNeed, MissingKeyError, modelWork } from "../src/core/needs-agent.js";
import { createStagehandWrapper } from "../src/core/stagehand-wrapper.js";

function step(fields: Record<string, unknown>): Step {
  return StepSchema.parse({ id: "s", ...fields });
}

const STEPS: Record<Step["type"], Step> = {
  visit: step({ type: "visit", url: "https://example.com" }),
  act: step({ type: "act", instruction: "Click Save" }),
  extract: step({ type: "extract", instruction: "the price" }),
  observe: step({ type: "observe", instruction: "the menu" }),
  wait_for: step({ type: "wait_for", ms: 1 }),
  assert_visual: step({ type: "assert_visual", instruction: "looks right" }),
  assert_dom: step({ type: "assert_dom", selector: "h1" }),
  assert_a11y: step({ type: "assert_a11y" }),
  check_email: step({ type: "check_email" }),
  screenshot: step({ type: "screenshot" }),
  computer_use: step({ type: "computer_use", task: "press the button" }),
  custom: step({ type: "custom", handler: "./handler.js" }),
};

function scripted(...steps: Step[]): Scenario {
  return ScenarioSchema.parse({
    id: "s",
    name: "S",
    priority: "P1",
    goal: "g",
    applies_to: { personas: ["*"] },
    scoring_dimensions: ["completion"],
    steps,
  });
}

describe("agentNeed", () => {
  it.each(["act", "extract", "observe"] as const)("a scenario with an %s step needs the component", (type) => {
    expect(agentNeed(scripted(STEPS.visit, STEPS[type]))).toBe("required");
  });

  it("no other built-in step needs it", () => {
    const others = Object.values(STEPS).filter((s) => !["act", "extract", "observe", "custom"].includes(s.type));
    expect(others).toHaveLength(8);
    for (const s of others) expect(agentNeed(scripted(s)), s.type).toBe("none");
    expect(agentNeed(scripted(...others))).toBe("none");
  });

  it("a custom step gets it when it is installed, since the handler may call it", () => {
    expect(agentNeed(scripted(STEPS.visit, STEPS.custom))).toBe("if-installed");
    expect(agentNeed(scripted(STEPS.custom, STEPS.act))).toBe("required");
  });

  it("an autonomous scenario always needs it, whatever its steps", () => {
    const autonomous = ScenarioSchema.parse({
      id: "a",
      name: "A",
      priority: "P1",
      goal: "g",
      mode: "autonomous",
      start_url: "https://example.com",
      success_criteria: [{ id: "c", description: "d" }],
      applies_to: { personas: ["*"] },
      scoring_dimensions: ["completion"],
    });
    expect(agentNeed(autonomous)).toBe("required");
    expect(agentNeed({ ...autonomous, steps: [STEPS.visit] })).toBe("required");
  });
});

describe("what a run needs a key for", () => {
  it("is the steps a model does or judges, each named once", () => {
    expect(modelWork(scripted(...Object.values(STEPS), STEPS.act))).toEqual(["act", "extract", "observe", "assert_visual", "computer_use"]);
    expect(modelWork({ mode: "autonomous", steps: undefined })).toEqual(["autonomous"]);
  });

  it("is nothing when the steps are fixed ones", () => {
    const fixed = Object.values(STEPS).filter((s) => !["act", "extract", "observe", "assert_visual", "computer_use"].includes(s.type));
    expect(fixed).toHaveLength(7);
    expect(modelWork(scripted(...fixed))).toEqual([]);
  });

  it("is named in the error, with a way on that needs no key", () => {
    const run = (name: string, ...steps: Step[]): Scenario => ({ ...scripted(...steps), name });
    const one = new MissingKeyError([run("Smoke", STEPS.visit), run("Signup", STEPS.act, STEPS.assert_visual)]).message;
    expect(one).toContain('needs a model for "Signup" (act, assert_visual).');
    expect(one).not.toContain("Smoke");
    expect(one).toContain("--scenario");
    expect(one).toContain("audit_url");
    const many = new MissingKeyError(["A", "B", "C", "D", "E"].map((name) => run(name, STEPS.act))).message;
    expect(many).toContain('"C" (act) and 2 more.');
  });
});

const persona = {
  id: "u1",
  display_name: "T",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "UTC",
  device_class: "desktop",
  payment_tier: "free",
  mental_model: "x",
  critical_concerns: [],
} as Persona;

let dir: string;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "needs-agent-"));
  // A component installed on this machine must not stand in for the missing one.
  vi.stubEnv("PIXELCHECK_HOME", dir);
  Object.assign(seen, { args: [], attached: 0, closed: 0, installed: true, onLaunch: undefined });
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9/devtools/browser/x" }),
  })) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const opensPort = (): boolean => seen.args.some((a) => a.startsWith("--remote-debugging-port"));

describe("the session a run gets", () => {
  // First, since it is said once per process.
  it("with the component: says once, before the browser opens, that other programs can connect to it", async () => {
    const notices = (): string[] => logged.filter((line) => /any program on this computer/.test(line));
    await createStagehandWrapper({ persona, artifactsDir: dir, agent: "none" });
    expect(notices()).toEqual([]);

    let before: string[] | undefined;
    seen.onLaunch = () => {
      before ??= notices();
    };
    await createStagehandWrapper({ persona, artifactsDir: dir, agent: "required" });
    expect(before).toHaveLength(1);
    await createStagehandWrapper({ persona, artifactsDir: dir, agent: "required" });
    expect(notices()).toHaveLength(1);
  });

  it("without the component: no debugging port, nothing attached, a page that works", async () => {
    const w = await createStagehandWrapper({ persona, artifactsDir: dir, agent: "none" });
    expect(seen.args.length).toBeGreaterThan(0);
    expect(opensPort()).toBe(false);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(seen.attached).toBe(0);
    expect(w.page).toBeDefined();
    expect(w.stagehand.page).toBe(w.page);
    expect(w.stagehand.context).toBe(w.context);
    await w.close();
    expect(seen.closed).toBe(1);
  });

  it("without the component: act, extract and observe reject and name the install command", async () => {
    const { stagehand } = await createStagehandWrapper({ persona, artifactsDir: dir, agent: "none" });
    for (const [name, call] of [
      ["act", () => stagehand.act("Click Save")],
      ["extract", () => stagehand.extract({ instruction: "the price" })],
      ["observe", () => stagehand.observe("the menu")],
    ] as const) {
      await expect(call(), name).rejects.toThrow(new RegExp(`${name}.*pixelcheck install agent`, "s"));
    }
    await expect(stagehand.close()).resolves.toBeUndefined();
  });

  it("if-installed: attached when the component is there, opened without it when it is not", async () => {
    await createStagehandWrapper({ persona, artifactsDir: dir, agent: "if-installed", apiKey: "not-a-key" });
    expect(opensPort()).toBe(true);
    expect(seen.attached).toBe(1);

    Object.assign(seen, { args: [], attached: 0, installed: false });
    const w = await createStagehandWrapper({ persona, artifactsDir: dir, agent: "if-installed", apiKey: "not-a-key" });
    expect(opensPort()).toBe(false);
    expect(seen.attached).toBe(0);
    await expect(w.stagehand.act("Click Save")).rejects.toThrow(/pixelcheck install agent/);
  });

  it("if-installed without a key: not attached, since it could do nothing, and a call says so", async () => {
    const w = await createStagehandWrapper({ persona, artifactsDir: dir, agent: "if-installed" });
    expect(opensPort()).toBe(false);
    expect(seen.attached).toBe(0);
    await expect(w.stagehand.act("Click Save")).rejects.toThrow(/ANTHROPIC_API_KEY/);
  });
});
