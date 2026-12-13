/**
 * The navigations a tool call makes go through gotoChecked, so a document
 * the network guard refused fails them: a scenario's visit step and the
 * start of an autonomous run. (`see`, `extract` and `act` are covered with a
 * real browser in tests/integration/playwright/guard-refused-page.test.ts.)
 *
 * The fake page records the refusal in the guard scope, as the guard's
 * proxy does before it answers, and answers with the guard's 403: either
 * for the navigation itself, or for one the page makes while it settles,
 * which it reports as Playwright's page events do.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/agent/signals/network.js", () => ({
  NetworkSignalCollector: class {
    constructor(_page: unknown) {}
    start(): void {}
    stop(): void {}
  },
}));
vi.mock("../src/agent/signals/errors.js", () => ({
  ErrorSignalCollector: class {
    constructor(_page: unknown) {}
    start(): void {}
    stop(): void {}
  },
}));
vi.mock("../src/agent/signals/performance.js", () => ({
  PerformanceSignalCollector: class {
    constructor(_page: unknown) {}
    async attach(): Promise<void> {}
  },
}));

import { runAutonomousLoop } from "../src/agent/agent-loop.js";
import { AgentEventBus } from "../src/agent/events.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { currentNetGuard, runWithNetGuard } from "../src/core/net-guard/scope.js";
import { executeStep, type StepContext } from "../src/handlers/index.js";
import type { Persona, ProjectConfig, Scenario, Step } from "../src/core/types.js";

const policy: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };
const START = "http://127.0.0.1:3000/go";
const META = "http://169.254.169.254/latest/meta-data/";

/** A page whose first navigation is refused by the guard, as a redirect to the metadata endpoint is. */
function refusedPage() {
  const visited: string[] = [];
  const page = {
    visited,
    goto: vi.fn(async (url: string) => {
      visited.push(url);
      if (url === "about:blank") return null;
      currentNetGuard()?.blocked.push({ target: META, cls: "metadata" });
      return { url: () => META, headers: () => ({ "x-pixelcheck-blocked": "metadata" }) };
    }),
    url: () => visited.at(-1) ?? "about:blank",
    waitForTimeout: vi.fn(async () => undefined),
    on: vi.fn(),
    off: vi.fn(),
    screenshot: vi.fn(async () => Buffer.from([1])),
    evaluate: vi.fn(async () => ({})),
  };
  return page;
}

const TOP = { frame: "top" };

/**
 * A page that loads, then sends the browser to the metadata endpoint while
 * it settles (in `waitForTimeout` or `waitForLoadState`), as a meta refresh
 * does: the guard records the refusal and answers 403 in its place.
 */
function pageThatMovesOn() {
  const visited: string[] = [];
  const listeners: Record<string, Array<(x: unknown) => void>> = {};
  let moved = false;
  const moveOn = async (): Promise<void> => {
    if (moved) return;
    moved = true;
    currentNetGuard()?.blocked.push({ target: META, cls: "metadata" });
    const req = { url: () => META, isNavigationRequest: () => true, frame: () => TOP, redirectedFrom: () => null };
    for (const fn of listeners.request ?? []) fn(req);
    const res = { url: () => META, headers: () => ({ "x-pixelcheck-blocked": "metadata" }), request: () => req };
    for (const fn of listeners.response ?? []) fn(res);
  };
  const page = {
    visited,
    goto: vi.fn(async (url: string) => {
      visited.push(url);
      return url === "about:blank" ? null : { url: () => url, headers: () => ({}) };
    }),
    url: () => visited.at(-1) ?? "about:blank",
    mainFrame: () => TOP,
    on: (event: string, fn: (x: unknown) => void) => {
      (listeners[event] ??= []).push(fn);
    },
    off: vi.fn(),
    waitForTimeout: vi.fn(moveOn),
    waitForLoadState: vi.fn(moveOn),
    screenshot: vi.fn(async () => Buffer.from([1])),
    evaluate: vi.fn(async () => ({})),
  };
  return page;
}

const recorder = {
  drainConsoleErrors: () => [],
  screenshot: vi.fn(async () => ({ filepath: "/tmp/x.png", sha256: "x" })),
};

const persona = {
  id: "p1",
  country: "US",
  locale: "en-US",
  timezone: "UTC",
  device_class: "desktop",
  payment_tier: "free",
} as unknown as Persona;

describe("a navigation the guard refused", () => {
  it.each([
    ["for the navigation itself", refusedPage],
    ["for a page the browser was sent to while it settled", pageThatMovesOn],
  ])("fails a scenario's visit step when the guard answered %s", async (_, makePage) => {
    const page = makePage();
    const ctx = {
      page,
      stagehand: {},
      recorder,
      persona,
      scenario: { id: "s1", start_url: START } as unknown as Scenario,
      models: { default: "m", critic: "m", computerUse: "m" },
      store: {},
      criticResults: [],
      cost: { value: 0 },
      stripeSecrets: {},
      diffResults: [],
    } as unknown as StepContext;
    const step = { id: "v1", type: "visit", url: START, retry: 0 } as Step;
    const r = await runWithNetGuard(policy, () => executeStep(step, ctx)).result;
    expect(r.status).not.toBe("pass");
    expect(r.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(page.visited).toEqual([START, "about:blank"]);
  });

  it.each([
    ["for the navigation itself", refusedPage],
    ["for a page the browser was sent to while it settled", pageThatMovesOn],
  ])("stops an autonomous run at its start URL when the guard answered %s", async (_, makePage) => {
    vi.stubEnv("AUDIT_PLAN_CACHE_DISABLED", "1");
    vi.stubEnv("AUDIT_MEMORY_DISABLED", "1");
    try {
      const page = makePage();
      const result = await runWithNetGuard(policy, () =>
        runAutonomousLoop({
          config: {
            base_url: START,
            models: { default: "m", critic: "m", computer_use: "m", planner: "m", navigator: "m", replan: "m" },
            agent: { default_max_actions: 1, default_replan_threshold: 1, default_max_replans: 0, criteria_check_interval: 1, dom_summary_max_elements: 10 },
          } as unknown as ProjectConfig,
          persona,
          scenario: { id: "s1", mode: "autonomous", start_url: START, goal: "g", success_criteria: [], hints: [], steps: [] } as unknown as Scenario,
          page: page as never,
          stagehand: {} as never,
          recorder: recorder as never,
          eventBus: new AgentEventBus("t"),
          cost: { value: 0 },
          stripeSecrets: {},
        }),
      ).result;
      const crash = result.issues.find((i) => i.description.startsWith("Autonomous loop crashed"));
      expect(crash?.description).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
      expect(page.visited).toEqual([START, "about:blank"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
