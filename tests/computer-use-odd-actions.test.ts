/**
 * Computer use: what the model is told when an action it asked for lacks
 * something, that nothing reaches the page then, and the limits on what one
 * action may do.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../src/core/llm.js", async (original) => ({
  ...(await original<typeof import("../src/core/llm.js")>()),
  getAnthropicClient: () => ({ messages: { create }, beta: { messages: { create } } }),
}));

import { runComputerUseTask } from "../src/core/computer-use.js";

type Block = { type: string; [key: string]: unknown };
const reply = (...content: Block[]) => ({ content, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
const DONE = reply({ type: "text", text: "done" });

/** Run one action and return what was done to the page and what the model was told. */
async function run(input: Record<string, unknown> | undefined, over: { screenshot?: () => Promise<Buffer>; name?: string; model?: string } = {}) {
  const done: string[] = [];
  const record = (name: string) => async (...args: unknown[]): Promise<void> => void done.push([name, ...args.map(String)].join(" "));
  const page = {
    viewportSize: () => ({ width: 1280, height: 800 }),
    screenshot: over.screenshot ?? (async () => Buffer.from("not really a picture")),
    mouse: {
      click: record("click"), dblclick: record("dblclick"), move: record("move"),
      down: record("mousedown"), up: record("mouseup"), wheel: record("wheel"),
    },
    keyboard: { type: record("type"), press: record("press"), down: record("keydown"), up: record("keyup") },
    waitForTimeout: async (ms: number): Promise<void> => void done.push(`wait ${ms}`),
  };
  create.mockResolvedValueOnce(reply({ type: "tool_use", id: "t1", name: over.name ?? "computer", ...(input && { input }) })).mockResolvedValueOnce(DONE);
  const result = await runComputerUseTask({ page: page as never, task: "buy it", model: over.model ?? "claude-haiku-4-5" });
  const { messages } = create.mock.lastCall![0] as { messages: { content: string | Block[] }[] };
  const told = messages.flatMap((m) => (typeof m.content === "string" ? [] : m.content)).find((b) => b.type === "tool_result") as unknown as { is_error?: boolean; content: { type: string; text?: string }[] };
  return { done, result, error: told.is_error === true, text: told.content.map((c) => c.text ?? `[${c.type}]`).join("\n") };
}

beforeEach(() => void create.mockReset());

describe("an action that lacks something", () => {
  it.each([
    ["mouse_move without a place", { action: "mouse_move" }, "mouse_move requires coordinate"],
    ["a click before the cursor was put anywhere", { action: "double_click" }, "the cursor has not been put anywhere yet"],
    ["a drag without an end", { action: "left_click_drag", start_coordinate: [1, 1] }, "requires start and end coordinates"],
    ["typing without text", { action: "type" }, "type requires text"],
    ["a key press without a key", { action: "key" }, "key requires text"],
    ["holding no key", { action: "hold_key", duration: 1 }, "hold_key requires text"],
    ["a call without any input", undefined, "Unsupported computer-use action: undefined"],
  ])("%s does nothing to the page, and the model is told why", async (_name, input, why) => {
    const { done, error, text, result } = await run(input);
    expect(done).toEqual([]);
    expect(error).toBe(true);
    expect(text).toContain(why);
    expect(result.history.map((h) => h.summary)).toContainEqual(expect.stringMatching(/→ error$/));
  });

  it("holds a key for one second when no time is given, and lets go of it", async () => {
    expect((await run({ action: "hold_key", text: "ctrl+a" })).done).toEqual(["keydown Control", "keydown a", "wait 1000", "keyup a", "keyup Control"]);
  });

  it("waits one second when no time is given", async () => {
    expect(await run({ action: "wait" })).toMatchObject({ done: ["wait 1000"], text: "waited 1s" });
  });
});

describe("a key press", () => {
  it("is repeated as asked, at most 100 times, and once for a count that is not a number", async () => {
    expect((await run({ action: "key", text: "Down", repeat: 3 })).done).toEqual(Array(3).fill("press ArrowDown"));
    expect((await run({ action: "key", text: "Tab", repeat: 1_000_000 })).done).toHaveLength(100);
    expect((await run({ action: "key", text: "Tab", repeat: "many" })).done).toEqual(["press Tab"]);
    expect((await run({ action: "key", text: "Tab", repeat: -4 })).done).toEqual(["press Tab"]);
  });

  it("can be the plus key itself", async () => {
    expect((await run({ action: "key", text: "+" })).done).toEqual(["press +"]);
  });
});

describe("a click with a word that is not a modifier key", () => {
  it("clicks without holding anything", async () => {
    expect((await run({ action: "left_click", coordinate: [10, 20], text: "please" })).done).toEqual(["click 10 20", "wait 300"]);
  });
});

describe("the page failing under an action", () => {
  it("is told to the model in the page's words, also when what was thrown is not an error", async () => {
    const { error, text } = await run({ action: "screenshot" }, { screenshot: () => Promise.reject("the tab is gone") });
    expect(error).toBe(true);
    expect(text).toBe("Error: the tab is gone");
  });
});
