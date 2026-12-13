/**
 * Steps the agent's model writes, in audit_url, explore_url and autonomous
 * scenarios.
 *
 * The model reads the page, so a page can put words in its mouth. A
 * scenario's own steps may use `${env.X}`, `${persona.x}`, `${stripe.x}` and
 * `${store.x}` templates. A model-written step used to get the same
 * substitution: a page that told the model to type `${env.ANTHROPIC_API_KEY}`
 * into a search box got the key.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Persona, Scenario, Step } from "../src/core/types.js";

const runCritic = vi.hoisted(() => vi.fn());
const runComputerUseTask = vi.hoisted(() => vi.fn());
const waitForMessage = vi.hoisted(() => vi.fn());

vi.mock("../src/core/critic.js", () => ({ runCritic }));
vi.mock("../src/core/computer-use.js", () => ({ runComputerUseTask }));
vi.mock("../src/core/email.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/email.js")>("../src/core/email.js")),
  waitForMessage,
}));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: vi.fn(async () => undefined) }));

import { executeStep, type StepContext } from "../src/handlers/index.js";

const SECRET = "value-from-the-server-env";

function makeCtx(startUrl = "https://shop.example/"): {
  ctx: StepContext;
  goto: ReturnType<typeof vi.fn>;
  act: ReturnType<typeof vi.fn>;
  extract: ReturnType<typeof vi.fn>;
  observe: ReturnType<typeof vi.fn>;
} {
  const goto = vi.fn(async () => undefined);
  const act = vi.fn(async () => ({ success: true }));
  const extract = vi.fn(async () => ({}));
  const observe = vi.fn(async () => []);
  const ctx = {
    page: { goto, waitForTimeout: vi.fn(async () => undefined), url: () => startUrl },
    stagehand: { act, extract, observe },
    recorder: {
      screenshot: vi.fn(async () => ({ filepath: "x.png", sha256: "0" })),
      screenshotSegments: vi.fn(async () => ({
        full: { filepath: "x.png", sha256: "0" },
        thumbnail: Buffer.from([1]),
        segments: [],
      })),
      drainConsoleErrors: vi.fn(() => []),
    },
    persona: { id: "p", display_name: "Persona Name" } as Persona,
    scenario: { id: "s", name: "s", mode: "autonomous", start_url: startUrl } as unknown as Scenario,
    models: { default: "m", critic: "m", computerUse: "m" },
    store: { saved: "stored-value" },
    criticResults: [],
    cost: { value: 0 },
    stripeSecrets: { "stripe.card": "4242" },
    diffResults: [],
  } as unknown as StepContext;
  return { ctx, goto, act, extract, observe };
}

const step = <T extends Step["type"]>(type: T, fields: Record<string, unknown>): Step =>
  ({ id: "auto-1", type, critical: false, critical_review: false, retry: 0, ...fields }) as Step;

beforeEach(() => {
  vi.stubEnv("PIXELCHECK_TEST_SECRET", SECRET);
  runCritic.mockReset();
  runCritic.mockResolvedValue({ scores: [], issues: [], costUsd: 0 });
  runComputerUseTask.mockReset();
  runComputerUseTask.mockResolvedValue({ success: true, costUsd: 0, actions: [] });
  waitForMessage.mockReset();
  waitForMessage.mockResolvedValue({ subject: "s", text: "t" });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("text in a model-written step", () => {
  const templated = "type ${env.PIXELCHECK_TEST_SECRET} ${persona.display_name} ${store.saved} ${stripe.card}";

  it("act: is used as written", async () => {
    const { ctx, act } = makeCtx();
    await executeStep(step("act", { instruction: templated }), ctx, "model");
    expect(act).toHaveBeenCalledTimes(1);
    expect(act.mock.calls[0]![0].action).toBe(templated);
  });

  it("extract and observe: are used as written", async () => {
    const { ctx, extract, observe } = makeCtx();
    await executeStep(step("extract", { instruction: templated }), ctx, "model");
    await executeStep(step("observe", { instruction: templated }), ctx, "model");
    expect(extract.mock.calls[0]![0].instruction).toBe(templated);
    expect(observe.mock.calls[0]![0].instruction).toBe(templated);
  });

  it("assert_visual: reaches the critic as written", async () => {
    const { ctx } = makeCtx();
    await executeStep(
      step("assert_visual", { instruction: templated, dimensions: ["visual_polish"] }),
      ctx,
      "model",
    );
    expect(runCritic.mock.calls[0]![0].instruction).toBe(templated);
  });

  it("computer_use: the task is used as written", async () => {
    const { ctx } = makeCtx();
    await executeStep(step("computer_use", { task: templated }), ctx, "model");
    expect(runComputerUseTask.mock.calls[0]![0].task).toBe(templated);
  });

  it("check_email: the expected subject and body are used as written", async () => {
    const { ctx } = makeCtx();
    ctx.tempInbox = { address: "a@b.example" } as StepContext["tempInbox"];
    await executeStep(
      step("check_email", { expected_subject_contains: templated, expected_body_contains: templated }),
      ctx,
      "model",
    );
    const matches = waitForMessage.mock.calls[0]![1] as (m: { subject: string; text?: string }) => boolean;
    expect(matches({ subject: templated, text: templated })).toBe(true);
    const filled = `type ${SECRET} Persona Name stored-value 4242`;
    expect(matches({ subject: filled, text: filled })).toBe(false);
  });

  it("a scenario's own step still fills its templates", async () => {
    const { ctx, act } = makeCtx();
    await executeStep(step("act", { instruction: "type ${env.PIXELCHECK_TEST_SECRET}" }), ctx);
    expect(act.mock.calls[0]![0].action).toBe(`type ${SECRET}`);
  });
});

describe("a model-written visit", () => {
  const visit = (url: string): Step => step("visit", { url, wait_until: "domcontentloaded" });

  it("is not filled from the server's environment", async () => {
    const { ctx, goto } = makeCtx();
    const result = await executeStep(visit("https://${env.PIXELCHECK_TEST_SECRET}.example/"), ctx, "model");
    for (const call of goto.mock.calls) expect(String(call[0])).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});
