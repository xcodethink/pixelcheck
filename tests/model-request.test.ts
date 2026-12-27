/**
 * What a request looks like when it leaves for a model, and what is said of a
 * reply that has no answer.
 *
 * The models of generation 5 think before they answer unless told otherwise,
 * and count it in `max_tokens`. A request written for the older ones then ends
 * before the first word of the answer, with no error. They can also decline a
 * request, which comes back as a normal reply with nothing in it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create };
  },
}));

import { callVision, _resetUnpricedWarningsForTests } from "../src/core/llm.js";
import { chargedCall, mostItCanUse } from "../src/core/charged-call.js";
import { DEFAULT_MODELS, MODEL_PRICES, needsComputerToolset, thinksUnasked } from "../src/core/models.js";
import { shapedForModel, whyNoAnswer } from "../src/core/model-request.js";
import { AnthropicProvider } from "../src/core/llm-provider.js";
import { createPlan, microReplan, type PlannedStep, type PlannerInput } from "../src/agent/planner.js";
import { navigatorDecide } from "../src/agent/navigator.js";
import { runCritic } from "../src/core/critic.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const THINKING = { type: "thinking", thinking: "", signature: "s" };
const usage = { input_tokens: 1000, output_tokens: 500 };
const declined = {
  content: [THINKING],
  stop_reason: "refusal",
  stop_details: { type: "refusal", category: "cyber", explanation: null },
  usage,
};
const cutOff = { content: [THINKING], stop_reason: "max_tokens", usage };

const ask = (model: string, maxTokens?: number) =>
  callVision({ model, userPrompt: "?", imageBase64: PNG.toString("base64"), ...(maxTokens ? { maxTokens } : {}) });

beforeEach(() => {
  create.mockReset();
  _resetUnpricedWarningsForTests();
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
  create.mockResolvedValue({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage });
});

describe("a request to a model that thinks unasked", () => {
  it("has room for the thinking and for a tokenizer that counts more", async () => {
    await ask(DEFAULT_MODELS.critic, 256);
    expect(create.mock.lastCall![0].max_tokens).toBe(1_370);
    await ask(DEFAULT_MODELS.critic, 4096);
    expect(create.mock.lastCall![0].max_tokens).toBe(13_530);
  });

  it("stays within what may be asked for without streaming, and never gets less than was asked for", () => {
    const shaped = (max_tokens: number) => shapedForModel({ model: DEFAULT_MODELS.critic, max_tokens }).max_tokens;
    expect(shaped(12_000)).toBe(21_333);
    expect(shaped(30_000)).toBe(30_000);
  });

  it("is held for all it can use, the room included", async () => {
    const send = vi.fn(async (_request: { max_tokens: number }) => ({ usage }));
    const request = { model: DEFAULT_MODELS.critic, max_tokens: 4096, messages: [] };
    await chargedCall(request, send);
    expect(mostItCanUse(send.mock.lastCall![0] as typeof request).outputTokens).toBe(13_530);
  });

  it("asks a default for low effort, and leaves a model the user chose at its own", async () => {
    await ask(DEFAULT_MODELS.critic);
    expect(create.mock.lastCall![0].output_config).toEqual({ effort: "low" });
    await ask("claude-opus-5-5");
    expect(create.mock.lastCall![0]).not.toHaveProperty("output_config");
  });
});

describe("a request to any other model", () => {
  it.each(["claude-sonnet-4-6", "claude-opus-4-8", "claude-haiku-4-5-20251001", "my-gateway-model"])("%s goes out as it was written", async (model) => {
    await ask(model, 512);
    const content = [
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
      { type: "text", text: "?" },
    ];
    expect(create.mock.lastCall![0]).toEqual({ model, max_tokens: 512, system: undefined, messages: [{ role: "user", content }] });
  });
});

describe("no request", () => {
  it.each(Object.keys(MODEL_PRICES))("to %s has a field that the newest models refuse", async (model) => {
    await ask(model);
    await new AnthropicProvider().chat([{ role: "user", content: "hi" }], { model, temperature: 0.2 });
    for (const [sent] of create.mock.calls) {
      for (const field of ["thinking", "temperature", "top_p", "top_k", "tool_choice"]) expect(sent).not.toHaveProperty(field);
    }
  });
});

describe("a model id", () => {
  it("says whether the model thinks unasked", () => {
    const thinking = Object.keys(MODEL_PRICES).filter(thinksUnasked);
    expect(thinking).toEqual(Object.keys(MODEL_PRICES).filter((id) => !/-4-\d/.test(id)));
  });

  it("says whether the model needs the computer toolset", () => {
    expect(Object.keys(MODEL_PRICES).filter(needsComputerToolset).sort()).toEqual([
      "claude-fable-5-2",
      "claude-haiku-5-5",
      "claude-mythos-5-2",
      "claude-opus-5-5",
      "claude-opus-5-6",
      "claude-sonnet-5-5",
      "claude-sonnet-5-6",
    ]);
  });
});

describe("a reply without an answer", () => {
  const persona = { id: "p", display_name: "P", locale: "en-US", critical_concerns: [] } as unknown as PlannerInput["persona"];
  const planning: PlannerInput = {
    goal: "g",
    success_criteria: [],
    hints: [],
    persona,
    current_url: "https://example.com/",
    dom_summary: "",
    history: [],
    failed_plans: [],
    remaining_budget_usd: 1,
  };
  const step: PlannedStep = { index: 0, action_type: "act", instruction: "click", reasoning: "", targets_criteria: [] };

  it("says that the model declined, and why, or that it ran out of room", () => {
    expect(whyNoAnswer(declined)).toMatch(/declined this request \(category: cyber\)/);
    expect(whyNoAnswer({ ...declined, stop_details: null })).toMatch(/declined this request\./);
    expect(whyNoAnswer(cutOff)).toMatch(/length limit/);
    expect(whyNoAnswer({ content: [{ type: "text" }], stop_reason: "max_tokens" })).toBeUndefined();
    expect(whyNoAnswer({ content: [{ type: "text" }], stop_reason: "end_turn" })).toBeUndefined();
  });

  it("keeps the cost of the call beside the reason", async () => {
    create.mockResolvedValue(declined);
    const resp = await ask(DEFAULT_MODELS.critic);
    expect(resp).toMatchObject({ text: "", inputTokens: 1000, outputTokens: 500 });
    expect(resp.noAnswer).toMatch(/declined/);
    expect(resp.costUsd).toBeGreaterThan(0);
  });

  it("has no text, also when a refusal broke off after some", async () => {
    create.mockResolvedValue({ ...declined, content: [{ type: "text", text: '{"scores": [' }] });
    expect((await ask(DEFAULT_MODELS.critic)).text).toBe("");
  });

  it("fails the critic with the reason and the cost, not as a reply that broke the format", async () => {
    create.mockResolvedValue(declined);
    const run = runCritic({
      model: DEFAULT_MODELS.critic,
      imageBuffers: [PNG],
      instruction: "look",
      stepId: "s",
      persona,
      scenario: { id: "s", goal: "g", scoring_dimensions: ["clarity"] },
    } as unknown as Parameters<typeof runCritic>[0]);
    await expect(run).rejects.toMatchObject({ message: expect.stringMatching(/declined/), costUsd: expect.any(Number) });
    await expect(run).rejects.not.toThrow(/critic prompt/);
  });

  it("fails a plan and a navigator decision with the reason, and counts the call", async () => {
    create.mockResolvedValue(declined);
    const cost = { value: 0 };
    await expect(createPlan(planning, DEFAULT_MODELS.planner, cost)).rejects.toThrow(/declined/);
    const afterPlan = cost.value;
    expect(afterPlan).toBeGreaterThan(0);
    const decision = navigatorDecide(
      { planned_step: step, persona: planning.persona, dom_summary: "", page_url: "https://example.com/", hints: [] },
      DEFAULT_MODELS.navigator,
      cost,
    );
    await expect(decision).rejects.toThrow(/declined/);
    expect(cost.value).toBeGreaterThan(afterPlan);
  });

  it("escalates a small plan change, with the reason", async () => {
    create.mockResolvedValue(declined);
    const input = { failed_step: step, failure_reason: "x", current_url: "https://example.com/", dom_summary: "", persona, hints: [] };
    const out = await microReplan(input, DEFAULT_MODELS.replan, { value: 0 });
    expect(out).toMatchObject({ kind: "escalate", reason: expect.stringMatching(/declined/) });
  });

  it("fails a chat, and a question about an image, with the reason", async () => {
    create.mockResolvedValue(declined);
    await expect(new AnthropicProvider().chat([{ role: "user", content: "hi" }])).rejects.toThrow(/declined/);
    await expect(new AnthropicProvider().vision(PNG.toString("base64"), "what is it?")).rejects.toThrow(/declined/);
  });
});
