/**
 * What `--observe` writes and streams: every agent event, in `events.ndjson`
 * at the top of the run folder, again per unit under `sessions/`, and to the
 * dashboard's clients. A step's error can quote what was typed, so the run's
 * secrets must be gone from all of them.
 *
 * The stores and the server are the real ones; only the browser, the steps
 * and the agent loop are stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentEventBus } from "../src/agent/events.js";
import type { Persona, ProjectConfig, Scenario, StepResult } from "../src/core/types.js";

const step = vi.fn<() => Promise<StepResult>>();
const loop = vi.fn<(opts: { eventBus: AgentEventBus }) => Promise<unknown>>();

vi.mock("../src/handlers/index.js", () => ({ executeStep: () => step() }));
vi.mock("../src/agent/agent-loop.js", () => ({
  runAutonomousLoop: (opts: { eventBus: AgentEventBus }) => loop(opts),
}));
// The browser below stands in for the component too, so the run may go ahead without it.
vi.mock("../src/core/agent-component.js", () => ({ requireAgentComponent: async () => class {} }));
vi.mock("../src/core/stagehand-wrapper.js", () => ({
  createStagehandWrapper: vi.fn(async () => ({
    page: { on: vi.fn(), off: vi.fn(), url: () => "https://example.com" },
    stagehand: {},
    fingerprint: { id: "fp" },
    close: async () => undefined,
    harPath: "/nonexistent/network.har",
  })),
}));
vi.mock("../src/core/recorder.js", () => ({
  Recorder: class {
    flushConsoleLog() {}
  },
}));
vi.mock("../src/observer/screencast.js", () => ({
  startScreencast: async () => ({ stop: async () => undefined }),
}));

import { runAudit } from "../src/core/runner.js";
import { _resetInterpolatedEnvKeysForTests, substituteTemplate } from "../src/core/scenario.js";
import { ObserverServer } from "../src/observer/server.js";

/** Holds a space, quotes and signs, so each encoding of it is different. */
const PASSWORD = 'Tr0ub4 "dor"+&/7c1d';
const ENV_VALUE = "env-value/5f+9a2e";

/** The secret as typed, URL-encoded (both ways), in Base64 and JSON-escaped. */
function forms(secret: string): string[] {
  return [
    secret,
    encodeURIComponent(secret),
    new URLSearchParams({ v: secret }).toString().slice(2),
    Buffer.from(secret).toString("base64"),
    JSON.stringify(secret).slice(1, -1),
  ];
}

const persona = {
  id: "us-desktop",
  display_name: "US Desktop User",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "America/New_York",
  device_class: "desktop",
  payment_tier: "free",
  mental_model: "casual",
  critical_concerns: [],
  test_credentials: { google_account: "someone@example.test", google_password: PASSWORD },
} as Persona;

const config = {
  project_name: "test-project",
  base_url: "https://example.com",
  default_concurrency: 1,
  budget_usd: 5,
  redact_patterns: [],
  models: { default: "m", critic: "m", computer_use: "m" },
} as unknown as ProjectConfig;

let tmp: string;
let sent: string[];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "observer-redaction-"));
  sent = [];
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  vi.spyOn(
    ObserverServer.prototype as unknown as { _broadcast(msg: unknown): void },
    "_broadcast",
  ).mockImplementation((msg) => void sent.push(JSON.stringify(msg)));
  _resetInterpolatedEnvKeysForTests();
  process.env.OBSERVER_REDACTION_VALUE = ENV_VALUE;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.OBSERVER_REDACTION_VALUE;
  _resetInterpolatedEnvKeysForTests();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Run one unit with the observer on; return the text of every events file. */
async function observedRun(scenario: Scenario): Promise<Map<string, string>> {
  await runAudit({
    config,
    personas: new Map([[persona.id, persona]]),
    scenarios: [scenario],
    matrix: [{ scenario, personaId: persona.id }],
    outputRoot: tmp,
    observe: true,
    observerPort: 0,
  } as Parameters<typeof runAudit>[0]);
  const files = fs
    .readdirSync(tmp, { recursive: true })
    .map(String)
    .filter((f) => path.basename(f) === "events.ndjson");
  return new Map(files.map((f) => [f, fs.readFileSync(path.join(tmp, f), "utf8")]));
}

function expectNoSecret(texts: Iterable<string>): void {
  for (const text of texts) {
    for (const secret of [PASSWORD, ENV_VALUE]) {
      for (const form of forms(secret)) expect(text).not.toContain(form);
      // An events file is JSON, so a value in it is escaped once more.
      for (const form of forms(secret)) expect(text).not.toContain(JSON.stringify(form).slice(1, -1));
    }
  }
}

describe("the observer's events", () => {
  it("hold no secret of a scripted unit, in any of its encodings", async () => {
    step.mockImplementation(async () => {
      // As a step does when it fills `${env.X}`.
      substituteTemplate("${env.OBSERVER_REDACTION_VALUE}", { env: process.env as Record<string, string> });
      return {
        step_id: "s1",
        step_type: "act",
        status: "fail",
        duration_ms: 1,
        retries_used: 0,
        error: `typed ${[...forms(PASSWORD), ...forms(ENV_VALUE)].join(" | ")} into #pw`,
      } as StepResult;
    });
    const files = await observedRun({
      id: "login",
      name: "Login",
      steps: [{ id: "s1", type: "act", instruction: "Type the password" }],
    } as unknown as Scenario);

    expect(files.size).toBe(2);
    for (const text of files.values()) {
      expect(text).toContain("step:failed");
      expect(text).toContain("[REDACTED]");
      expect(text).toContain("into #pw");
    }
    expect(sent.join("\n")).toContain("step:failed");
    expectNoSecret(files.values());
    expectNoSecret(sent);
    if (process.platform !== "win32") {
      for (const file of files.keys()) {
        const full = path.join(tmp, file);
        expect(fs.statSync(full).mode & 0o777).toBe(0o600);
        expect(fs.statSync(path.dirname(full)).mode & 0o777).toBe(0o700);
      }
    }
  });

  it("hold no secret of an autonomous unit, at any depth, nor a token in an address", async () => {
    loop.mockImplementation(async ({ eventBus }) => {
      eventBus.emitEvent("plan:created", {
        plan_id: "p1",
        steps: [{ index: 0, instruction: `Type ${PASSWORD}`, nested: { list: [PASSWORD] } }],
        reasoning: "open https://example.com/login?token=tok-3b9d51&lang=en first",
      });
      return { stepResults: [], criticResults: [], issues: [], agent_summary: undefined };
    });
    const files = await observedRun({
      id: "explore",
      name: "Explore",
      mode: "autonomous",
      goal: "look around",
      start_url: "https://example.com",
      success_criteria: [],
    } as unknown as Scenario);

    expect(files.size).toBe(2);
    for (const text of files.values()) {
      expect(text).toContain("plan:created");
      expect(text).toContain("lang=en");
      expect(text).not.toContain("tok-3b9d51");
    }
    expectNoSecret(files.values());
    expectNoSecret(sent);
  });
});
