/**
 * Computer use with values the model must not see: the task names only
 * `%name%` placeholders, and a placeholder in text the model types is
 * replaced with its value as it is typed. No request to the model holds a
 * value.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const mockCreate = vi.hoisted(() => vi.fn());

vi.mock("../src/core/llm.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/llm.js")>("../src/core/llm.js")),
  getAnthropicClient: () => ({ beta: { messages: { create: mockCreate } } }) as never,
  estimateCost: () => 0,
}));
vi.mock("../src/core/cost-guard.js", async () => ({
  ...(await vi.importActual<typeof import("../src/core/cost-guard.js")>("../src/core/cost-guard.js")),
  getCostGuard: () => ({ checkBudget: () => undefined, recordUsage: () => undefined }),
}));

import { runComputerUseTask } from "../src/core/computer-use.js";

const SECRET = "typed-secret-value-81b3";

function mkPage() {
  return {
    viewportSize: () => ({ width: 1280, height: 800 }),
    screenshot: vi.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    mouse: { click: vi.fn(async () => undefined) },
    keyboard: { type: vi.fn(async (_text: string, _opts?: unknown) => undefined) },
    waitForTimeout: vi.fn(async () => undefined),
  };
}

const reply = (content: unknown[]) => ({ content, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });

beforeEach(() => {
  mockCreate.mockReset();
});

describe("computer use with variables", () => {
  it("types a placeholder's value, and no request to the model holds it", async () => {
    mockCreate
      .mockResolvedValueOnce(
        reply([{ type: "tool_use", id: "t1", name: "computer", input: { action: "type", text: "pw: %PASSWORD%" } }]),
      )
      .mockResolvedValueOnce(reply([{ type: "text", text: "done" }]));
    const page = mkPage();
    const result = await runComputerUseTask({
      page: page as never,
      task: "Sign in with %PASSWORD%",
      model: "m",
      variables: { PASSWORD: SECRET },
    });

    expect(page.keyboard.type).toHaveBeenCalledTimes(1);
    expect(page.keyboard.type.mock.calls[0]![0]).toBe(`pw: ${SECRET}`);

    expect(mockCreate).toHaveBeenCalledTimes(2);
    const sent = JSON.stringify(mockCreate.mock.calls);
    expect(sent).not.toContain(SECRET);
    const first = (mockCreate.mock.calls[0]![0] as { messages: Array<{ content: unknown }> }).messages[0]!;
    expect(String(first.content)).toContain("Sign in with %PASSWORD%");
    expect(String(first.content)).toContain("These placeholders stand for values you are not shown: %PASSWORD%.");

    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("sends the task as written and types text as written when there are no variables", async () => {
    mockCreate
      .mockResolvedValueOnce(
        reply([{ type: "tool_use", id: "t1", name: "computer", input: { action: "type", text: "%PASSWORD%" } }]),
      )
      .mockResolvedValueOnce(reply([{ type: "text", text: "done" }]));
    const page = mkPage();
    await runComputerUseTask({ page: page as never, task: "Sign in", model: "m" });
    const first = (mockCreate.mock.calls[0]![0] as { messages: Array<{ content: unknown }> }).messages[0]!;
    expect(first.content).toBe("Sign in");
    expect(page.keyboard.type.mock.calls[0]![0]).toBe("%PASSWORD%");
  });
});
