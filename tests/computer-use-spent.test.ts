/**
 * runComputerUseTask adds each paid model call to `spent` as it goes, so a
 * caller still knows what a task cost when it throws part-way through.
 * Stand-ins as in tests/computer-use.test.ts: a flat $0.001 per call.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn(() => ({ beta: { messages: { create: mockCreate } } })),
}));

vi.mock("../src/core/llm.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/llm.js")>("../src/core/llm.js");
  return {
    ...actual,
    getAnthropicClient: () => ({ beta: { messages: { create: mockCreate } } }) as never,
    estimateCost: () => 0.001,
  };
});

const mockRecord = vi.fn();

vi.mock("../src/core/cost-guard.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/cost-guard.js")>("../src/core/cost-guard.js")),
  getCostGuard: () => ({ checkBudget: () => undefined, recordUsage: (...args: unknown[]) => mockRecord(...args) }),
}));

import { runComputerUseTask } from "../src/core/computer-use.js";

const page = {
  viewportSize: () => ({ width: 1280, height: 800 }),
  screenshot: vi.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  waitForTimeout: vi.fn(async () => undefined),
};

const screenshotTurn = {
  content: [{ type: "tool_use", id: "tu-1", name: "computer", input: { action: "screenshot" } }],
  stop_reason: "tool_use",
  usage: { input_tokens: 100, output_tokens: 50 },
};

beforeEach(() => {
  mockCreate.mockReset();
  mockRecord.mockReset();
});

describe("runComputerUseTask's spent", () => {
  it("holds the calls paid for before a later call throws", async () => {
    mockCreate
      .mockResolvedValueOnce(screenshotTurn)
      .mockResolvedValueOnce(screenshotTurn)
      .mockRejectedValueOnce(new Error("the model call timed out"));
    const spent = { value: 0 };
    await expect(
      runComputerUseTask({ page: page as never, task: "t", model: "m", maxIterations: 5, spent }),
    ).rejects.toThrow("timed out");
    expect(spent.value).toBeCloseTo(0.002, 6);
  });

  it("holds the call that crossed a budget cap, which the ledger charged before throwing", async () => {
    mockCreate.mockResolvedValue(screenshotTurn);
    mockRecord.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      throw new Error("daily usd cap exceeded after this call");
    });
    const spent = { value: 0 };
    await expect(
      runComputerUseTask({ page: page as never, task: "t", model: "m", maxIterations: 5, spent }),
    ).rejects.toThrow("cap exceeded");
    expect(mockRecord).toHaveBeenCalledTimes(2);
    expect(spent.value).toBeCloseTo(0.002, 6);
  });

  it("equals the result's cost when the task finishes", async () => {
    mockCreate.mockResolvedValueOnce(screenshotTurn).mockResolvedValueOnce({
      content: [{ type: "text", text: "done" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 50 },
    });
    const spent = { value: 0 };
    const result = await runComputerUseTask({ page: page as never, task: "t", model: "m", maxIterations: 5, spent });
    expect(result.costUsd).toBeCloseTo(0.002, 6);
    expect(spent.value).toBeCloseTo(result.costUsd, 9);
  });
});
