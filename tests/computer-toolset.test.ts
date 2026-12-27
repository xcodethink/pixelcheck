/**
 * Computer use with the models that take only the toolset of 2026-08-01.
 *
 * It differs from the older tool in what is declared, in where a call names
 * its action, in what a result must repeat, and in that one reply can hold
 * several actions that are run in order until one fails. The older models
 * keep the older tool; tests/computer-use.test.ts covers that one.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const create = vi.fn();
const createOld = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: class {
    messages = { create };
    beta = { messages: { create: createOld } };
  },
}));

import { runComputerUseTask } from "../src/core/computer-use.js";
import { DEFAULT_MODELS } from "../src/core/models.js";

type Block = Record<string, unknown> & { type: string };

const usage = { input_tokens: 1000, output_tokens: 100 };
const thinking: Block = { type: "thinking", thinking: "", signature: "sig" };
const reply = (...content: Block[]) => ({ content, stop_reason: content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn", usage });
const call = (name: string, input: Record<string, unknown> = {}, id = name): Block => ({ type: "tool_use", id, name, toolset_name: "computer", input });
const done = reply({ type: "text", text: "Done." });

/** A page that notes what was done to it, one line for each action. */
function fakePage(size = { width: 1280, height: 800 }) {
  const did: string[] = [];
  const note =
    (name: string) =>
    async (...args: unknown[]): Promise<void> => {
      did.push([name, ...args.map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))].join(" "));
    };
  const on = (prefix: string, names: string[]) => Object.fromEntries(names.map((n) => [n, note(`${prefix}.${n}`)]));
  const page = {
    viewportSize: () => size,
    screenshot: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    waitForTimeout: async () => undefined,
    mouse: on("mouse", ["click", "dblclick", "move", "down", "up", "wheel"]),
    keyboard: on("keyboard", ["type", "press", "down", "up"]),
  };
  return { page: page as unknown as Parameters<typeof runComputerUseTask>[0]["page"], did };
}

/** Run a task in which the model replies with `turns`, then ends it. */
async function run(turns: Block[][], options: Partial<Parameters<typeof runComputerUseTask>[0]> = {}, size?: { width: number; height: number }) {
  for (const turn of turns) create.mockResolvedValueOnce(reply(...turn));
  create.mockResolvedValueOnce(done);
  const { page, did } = fakePage(size);
  const result = await runComputerUseTask({ page, task: "t", model: DEFAULT_MODELS.computer_use, ...options });
  const sent = create.mock.calls.map(([request]) => request as Record<string, unknown> & { messages: Array<{ role: string; content: Block[] }> });
  const results = sent.at(-1)!.messages.filter((m) => m.role === "user").slice(1).flatMap((m) => m.content);
  return { result, did, sent, results };
}

beforeEach(() => {
  create.mockReset();
  createOld.mockReset();
  vi.stubEnv("ANTHROPIC_API_KEY", "test");
});

describe("computer use with the toolset", () => {
  it("declares the toolset, without the action it cannot do, on the API that needs no beta header", async () => {
    const { sent } = await run([]);
    expect(sent[0]!.tools).toEqual([{ type: "computer_toolset_20260801", configs: { zoom: { enabled: false } } }]);
    expect(sent[0]).not.toHaveProperty("betas");
    expect(createOld).not.toHaveBeenCalled();
  });

  it("keeps the older tool, and the request as it was, for a model that takes it", async () => {
    createOld.mockResolvedValue(done);
    const { page } = fakePage();
    await runComputerUseTask({ page, task: "t", model: "claude-opus-4-6" });
    expect(create).not.toHaveBeenCalled();
    expect(createOld.mock.lastCall![0]).toMatchObject({
      model: "claude-opus-4-6",
      max_tokens: 4096,
      betas: ["computer-use-2025-11-24"],
      tools: [{ type: "computer_20251124", name: "computer", display_width_px: 1280, display_height_px: 800, display_number: 1 }],
    });
    expect(createOld.mock.lastCall![0]).not.toHaveProperty("output_config");
  });

  it("does the action the call is named for, and repeats the toolset's name on the result", async () => {
    const { did, results, result } = await run([[call("left_click", { coordinate: [10, 20] })]]);
    expect(did).toEqual(["mouse.click 10 20"]);
    expect(results).toMatchObject([{ type: "tool_result", tool_use_id: "left_click", toolset_name: "computer" }]);
    expect(results[0]).not.toHaveProperty("is_error");
    expect(result.history.map((h) => h.summary)).toContain("left_click → ok");
  });

  it("sends the model's own turn back unchanged, thinking included", async () => {
    const turn = [thinking, call("screenshot")];
    const { sent } = await run([turn]);
    expect(sent[1]!.messages.filter((m) => m.role === "assistant")[0]!.content).toEqual(turn);
  });

  it("does several actions in order", async () => {
    const { did, results } = await run([
      [call("left_click", { coordinate: [5, 5] }, "a"), call("type", { text: "hi" }, "b"), call("key", { text: "Return" }, "c")],
    ]);
    expect(did).toEqual(["mouse.click 5 5", 'keyboard.type hi {"delay":20}', "keyboard.press Enter"]);
    expect(results.map((r) => r.tool_use_id)).toEqual(["a", "b", "c"]);
  });

  it("stops at the action that failed, and answers the rest as not done", async () => {
    const { did, results } = await run([
      [call("mouse_move", { coordinate: [5, 5] }, "a"), call("telepathy", {}, "b"), call("type", { text: "hi" }, "c"), call("screenshot", {}, "d")],
    ]);
    expect(did).toEqual(["mouse.move 5 5"]);
    expect(results.map((r) => [r.tool_use_id, r.is_error ?? false])).toEqual([["a", false], ["b", true], ["c", true], ["d", true]]);
    const notDone = [{ type: "text", text: "Not executed: an earlier computer action in this turn failed." }];
    expect(results.slice(2).map((r) => r.content)).toEqual([notDone, notDone]);
    expect(results.every((r) => r.toolset_name === "computer")).toBe(true);
  });

  it("acts at the cursor when a call gives no place, and says where the cursor is", async () => {
    // 2560x1600 is sent at 1356x847, so the places differ from the page's.
    const { did, results } = await run(
      [[call("mouse_move", { coordinate: [678, 100] }, "a"), call("left_click", {}, "b"), call("cursor_position", {}, "c"), call("scroll", { scroll_direction: "down", scroll_amount: 2 }, "d")]],
      {},
      { width: 2560, height: 1600 },
    );
    const at = did[0]!.replace("mouse.move ", "");
    expect(did).toEqual([`mouse.move ${at}`, `mouse.click ${at}`, "mouse.wheel 0 200"]);
    expect(results[2]!.content).toEqual([{ type: "text", text: "X=678, Y=100" }]);
  });

  it("asks for a place when the cursor has not been put anywhere", async () => {
    const { did, results } = await run([[call("left_click")]]);
    expect(did).toEqual([]);
    expect(results[0]).toMatchObject({ is_error: true, content: [{ text: expect.stringMatching(/coordinate/) }] });
  });

  it("presses and releases the button where the cursor is", async () => {
    const { did } = await run([
      [call("mouse_move", { coordinate: [1, 2] }, "a"), call("left_mouse_down", {}, "b"), call("mouse_move", { coordinate: [30, 40] }, "c"), call("left_mouse_up", {}, "d")],
    ]);
    expect(did).toEqual(["mouse.move 1 2", "mouse.down", "mouse.move 30 40", "mouse.up"]);
  });

  it("drags from start_coordinate to coordinate", async () => {
    const { did } = await run([[call("left_click_drag", { start_coordinate: [1, 2], coordinate: [30, 40] })]]);
    expect(did).toEqual(["mouse.move 1 2", "mouse.down", 'mouse.move 30 40 {"steps":10}', "mouse.up"]);
  });

  it("holds every modifier it is given for the click, and lets go also when the click fails", async () => {
    const { did } = await run([[call("double_click", { coordinate: [1, 2], text: "ctrl+shift" })]]);
    expect(did).toEqual(["keyboard.down Control", "keyboard.down Shift", "mouse.dblclick 1 2", "keyboard.up Shift", "keyboard.up Control"]);

    create.mockReset();
    create.mockResolvedValueOnce(reply(call("left_click", { coordinate: [1, 2], text: "shift" }))).mockResolvedValueOnce(done);
    const { page, did: after } = fakePage();
    page.mouse.click = async () => {
      throw new Error("page closed");
    };
    await runComputerUseTask({ page, task: "t", model: DEFAULT_MODELS.computer_use });
    expect(after).toEqual(["keyboard.down Shift", "keyboard.up Shift"]);
  });

  it("presses a key as often as it is asked to, within the toolset's 100", async () => {
    const { did } = await run([[call("key", { text: "Tab", repeat: 4 }, "a"), call("key", { text: "Down", repeat: 5000 }, "b")]]);
    expect(did.filter((d) => d === "keyboard.press Tab")).toHaveLength(4);
    expect(did.filter((d) => d === "keyboard.press ArrowDown")).toHaveLength(100);
  });

  it("knows the names the toolset gives to keys", async () => {
    const { did } = await run([[..."Return|alt+Tab|ctrl+shift+t|super+a|BackSpace|space|Page_Down|Left".split("|").map((text, i) => call("key", { text }, String(i)))]]);
    expect(did.map((d) => d.replace("keyboard.press ", ""))).toEqual(["Enter", "Alt+Tab", "Control+Shift+t", "Meta+a", "Backspace", "Space", "PageDown", "ArrowLeft"]);
  });

  it("holds a combination of keys", async () => {
    const { did } = await run([[call("hold_key", { text: "ctrl+a", duration: 1 })]]);
    expect(did).toEqual(["keyboard.down Control", "keyboard.down a", "keyboard.up a", "keyboard.up Control"]);
  });
});

describe("a computer-use reply that ends the task without doing it", () => {
  const spent = () => ({ value: 0 });

  it.each([DEFAULT_MODELS.computer_use, "claude-opus-4-6"])("is an error with %s when the model declined, not a finished task", async (model) => {
    const refusal = { content: [], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber" }, usage };
    create.mockResolvedValue(refusal);
    createOld.mockResolvedValue(refusal);
    const cost = spent();
    const { page } = fakePage();
    await expect(runComputerUseTask({ page, task: "t", model, spent: cost })).rejects.toThrow(/declined this request \(category: cyber\)/);
    expect(cost.value).toBeGreaterThan(0);
  });

  it("is an error when the reply was cut off, with or without text", async () => {
    for (const content of [[thinking], [thinking, { type: "text", text: "I will now" }]]) {
      create.mockResolvedValue({ content, stop_reason: "max_tokens", usage });
      const { page } = fakePage();
      await expect(runComputerUseTask({ page, task: "t", model: DEFAULT_MODELS.computer_use })).rejects.toThrow(/length limit/);
    }
  });
});
