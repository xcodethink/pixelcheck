/**
 * What the goal-driven audit does with a planner's reply that is not quite
 * what was asked for, and what the planner is told: the person's hints and
 * concerns, and what has been tried.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../src/core/llm.js", async (original) => ({
  ...(await original<typeof import("../src/core/llm.js")>()),
  getAnthropicClient: () => ({ messages: { create } }),
}));

import { createPlan, microReplan, type PlannerInput } from "../src/agent/planner.js";
import type { Persona } from "../src/core/types.js";

const MODEL = "claude-haiku-4-5";
const persona: Persona = {
  id: "p", display_name: "Aisha", country: "MY", language: "ms", locale: "ms-MY", timezone: "Asia/Kuala_Lumpur",
  device_class: "mobile", payment_tier: "free", mental_model: "Compares prices first.", critical_concerns: [],
};
const input = (over: Partial<PlannerInput> = {}): PlannerInput => ({
  goal: "Buy a ticket",
  success_criteria: [],
  hints: [],
  persona,
  current_url: "https://shop.example/",
  dom_summary: "<button>Buy</button>",
  history: [],
  failed_plans: [],
  remaining_budget_usd: 1,
  ...over,
}) as PlannerInput;
const answer = (value: unknown): void => {
  create.mockResolvedValueOnce({
    content: [{ type: "text", text: JSON.stringify(value) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 100, output_tokens: 50 },
  });
};
/** The system text and the text of the message of the last request. */
const sent = (): { system: string; user: string } => {
  const request = create.mock.lastCall![0] as { system: string; messages: { content: { type: string; text?: string }[] }[] };
  return { system: request.system, user: request.messages[0]!.content.map((c) => c.text ?? "").join("\n") };
};

beforeEach(() => void create.mockReset());

describe("a plan", () => {
  it("numbers its steps itself, and turns an action it does not know into one the browser can try", async () => {
    answer({
      reasoning: "Go straight to the checkout",
      steps: [
        { index: 7, action_type: "teleport", instruction: "Open the cart" },
        { index: 7, action_type: "wait", instruction: "Wait for the total", reasoning: "It loads late", targets_criteria: ["paid"] },
      ],
    });
    const { plan } = await createPlan(input(), MODEL, { value: 0 });
    expect(plan.steps).toEqual([
      { index: 0, action_type: "act", instruction: "Open the cart", reasoning: "", targets_criteria: [] },
      { index: 1, action_type: "wait", instruction: "Wait for the total", reasoning: "It loads late", targets_criteria: ["paid"] },
    ]);
  });

  it("is empty, not a crash, when the reply names no steps", async () => {
    const cost = { value: 0.5 };
    answer({});
    const { plan, costUsd } = await createPlan(input(), MODEL, cost);
    expect(plan).toMatchObject({ reasoning: "", steps: [] });
    expect(costUsd).toBeGreaterThan(0);
    expect(cost.value).toBeCloseTo(0.5 + costUsd, 10);
  });

  it("is asked for with the hints and the persona's concerns, and without empty headings when there are none", async () => {
    answer({ steps: [] });
    await createPlan(input({
      hints: [{ condition: "a cookie banner covers the page", suggestion: "accept it first" }],
      persona: { ...persona, critical_concerns: ["hidden fees", "no local payment"] },
    }), MODEL, { value: 0 });
    expect(sent().user).toContain('- When: "a cookie banner covers the page" → accept it first');
    expect(sent().system).toContain("- Critical concerns: hidden fees, no local payment");

    answer({ steps: [] });
    await createPlan(input(), MODEL, { value: 0 });
    expect(sent().user).not.toContain("## Hints");
    expect(sent().system).not.toContain("Critical concerns");
  });
});

describe("the repair of one failed step", () => {
  const failed = { index: 3, action_type: "extract" as const, instruction: "Read the total", reasoning: "to compare", targets_criteria: ["total"] };
  const repair = (hints: PlannerInput["hints"] = []) => microReplan({
    failed_step: failed, failure_reason: "nothing found", current_url: "https://shop.example/cart",
    dom_summary: "<p>Total 5</p>", persona, hints,
  }, MODEL, { value: 0 });

  it("keeps the step's place, kind and criteria when the new step names only what to do", async () => {
    answer({ kind: "rewrite", replacement: { instruction: "Read the amount next to Total" } });
    expect(await repair()).toMatchObject({
      kind: "rewrite",
      replacement: { index: 3, action_type: "extract", instruction: "Read the amount next to Total", targets_criteria: ["total"] },
    });
  });

  it("asks for a new plan when the new step does not say what to do", async () => {
    answer({ kind: "rewrite", replacement: { action_type: "act" } });
    expect(await repair()).toMatchObject({ kind: "escalate" });
  });

  it("may leave the step out without giving a reason", async () => {
    answer({ kind: "skip" });
    expect(await repair()).toMatchObject({ kind: "skip", reason: "skipped" });
  });

  it("is told the hints", async () => {
    answer({ kind: "skip" });
    await repair([{ condition: "the cart is empty", suggestion: "add a ticket" }]);
    expect(sent().user).toContain('- When: "the cart is empty" → add a ticket');
  });
});
