/**
 * Numbers a caller gives a page tool are kept within a range, and the reply
 * says when one was not.
 *
 * A `timeout_ms` of 0 meant "wait for ever", and one above the longest
 * delay a timer can hold left the whole call without a limit; a `wait` step
 * could sleep for days, and a screen could be one pixel wide. None of that
 * was said in the reply.
 *
 * The dispatcher is called directly, with the real tool schemas and fake
 * handlers that record what they receive.
 */
import { describe, expect, it, vi } from "vitest";

import { boundArgs, boundedNumber, SCREEN_PX, TIMEOUT_MS, WAIT_MS } from "../src/mcp/bounded-args.js";
import { callTimeLimit, CALL_TIME_MARGIN_MS } from "../src/mcp/call-time-limit.js";
import { ToolRegistry, type ToolDefinition } from "../src/mcp/registry.js";
import { textResult, type ToolContent } from "../src/mcp/result.js";
import { ALL_TOOLS, makeCallToolHandler } from "../src/mcp/server.js";

const real = (name: string): ToolDefinition<ToolContent> => ALL_TOOLS.find((t) => t.name === name)!;
const ODD = [0, -1, 3e9, Number.NaN, Number.POSITIVE_INFINITY];

/** Calls `name` through the dispatcher: what its handler received, and the reply's text blocks. */
async function call(name: string, args: Record<string, unknown>): Promise<{ got: Record<string, unknown>; texts: string[] }> {
  const registry = new ToolRegistry();
  let got: Record<string, unknown> = {};
  registry.register({
    ...real(name),
    handler: async (a: Record<string, unknown>) => {
      got = a;
      return textResult('{"ok":true}');
    },
  });
  const handle = makeCallToolHandler(registry, () => undefined, () => null, () => null);
  const reply = (await handle(
    { method: "tools/call", params: { name, arguments: args } } as never,
    { signal: new AbortController().signal, requestId: 1, sendNotification: vi.fn(), sendRequest: vi.fn() } as never,
  )) as { content: Array<{ text: string }> };
  return { got, texts: reply.content.map((c) => c.text) };
}

describe("boundedNumber", () => {
  it("keeps a number in range and moves one outside it to the nearest end", () => {
    expect(boundedNumber(5000, TIMEOUT_MS)).toBe(5000);
    expect([0, -1, 99.9, 3e9, Infinity, -Infinity].map((n) => boundedNumber(n, TIMEOUT_MS))).toEqual([
      100, 100, 100, 600_000, 600_000, 100,
    ]);
    expect([0, -1, 3e9].map((n) => boundedNumber(n, WAIT_MS))).toEqual([0, 0, 60_000]);
    expect([0, 199, 1280, 4001].map((n) => boundedNumber(n, SCREEN_PX))).toEqual([200, 200, 1280, 4000]);
    expect(boundedNumber(Number.NaN, TIMEOUT_MS)).toBeUndefined();
  });
});

describe("a call with a number out of range", () => {
  it("runs with the nearest accepted value, and the reply says so", async () => {
    const { got, texts } = await call("see", {
      url: "https://example.com",
      timeout_ms: 0,
      viewport_width: 100,
      viewport_height: 90_000,
    });
    expect(got).toEqual({ url: "https://example.com", timeout_ms: 100, viewport_width: 200, viewport_height: 4000 });
    expect(texts.at(-1)).toBe(
      "Argument check: see accepts these numbers only within a range, so other values were used.\n" +
        "- `viewport_width` 100 is below 200, so 200 was used.\n" +
        "- `viewport_height` 90000 is above 4000, so 4000 was used.\n" +
        "- `timeout_ms` 0 is below 100, so 100 was used.",
    );
  });

  it("leaves alone one side of a viewport, which is not used without the other, and says only that", async () => {
    const { got, texts } = await call("see", { url: "https://example.com", viewport_width: 100 });
    expect(got).toEqual({ url: "https://example.com", viewport_width: 100 });
    expect(texts.slice(1).join("\n")).toContain("`viewport_width` was given without `viewport_height`, so no viewport was applied. Give both.");
    expect(texts.join("\n")).not.toContain("was used");
  });

  it("covers each step of act and each side of compare", async () => {
    const steps = [
      { type: "click", selector: "#a", timeout_ms: 3e9 },
      { type: "wait", ms: 86_400_000 },
      { type: "scroll", delta_y: -5000 },
    ];
    const { got, texts } = await call("act", { url: "https://example.com", steps });
    expect(got.steps).toEqual([
      { type: "click", selector: "#a", timeout_ms: 600_000 },
      { type: "wait", ms: 60_000 },
      { type: "scroll", delta_y: -5000 },
    ]);
    expect(texts.at(-1)).toContain("- `steps[0].timeout_ms` 3000000000 is above 600000, so 600000 was used.");
    expect(texts.at(-1)).toContain("- `steps[1].ms` 86400000 is above 60000, so 60000 was used.");
    // The caller's own object is left as it was.
    expect(steps[0]!.timeout_ms).toBe(3e9);

    const compared = await call("compare", {
      a: { url: "https://a.example", viewport_width: 1, viewport_height: 800 },
      b: { capture: { url_final: "https://b.example", title: "", screenshot_path: "/tmp/x.png", timeout_ms: 1 } },
    });
    expect(compared.got.a).toMatchObject({ viewport_width: 200 });
    expect(compared.texts.at(-1)).toContain("`a.viewport_width` 1 is below 200");
    // A capture is another tool's result, not arguments.
    expect(compared.got.b).toMatchObject({ capture: { timeout_ms: 1 } });
  });

  it("leaves out a number that is not one, and says so", async () => {
    const { got, texts } = await call("see", { url: "https://example.com", timeout_ms: Number.NaN });
    expect(got).toEqual({ url: "https://example.com" });
    expect(texts.at(-1)).toContain("- `timeout_ms` is not a number, so it was left out.");
  });

  it("says nothing, and changes nothing, when all are in range", async () => {
    const args = { url: "https://example.com", timeout_ms: 100, viewport_width: 4000, viewport_height: 200 };
    const { got, texts } = await call("see", args);
    expect(got).toEqual(args);
    expect(texts).toHaveLength(1);
  });

  it("leaves a value of another type to the argument check", async () => {
    const { got, texts } = await call("see", { url: "https://example.com", timeout_ms: "0" });
    expect(got.timeout_ms).toBe("0");
    expect(texts.at(-1)).toContain("`timeout_ms` must be a number");
    expect(texts.at(-1)).not.toContain("within a range");
  });

  it("is explained, and has a time limit, on every page tool", async () => {
    const pages: Record<string, Record<string, unknown>> = {
      see: { url: "https://example.com" },
      act: { url: "https://example.com", steps: [] },
      extract: { url: "https://example.com", instruction: "x", schema: { type: "object" } },
      judge: { url: "https://example.com" },
      compare: { a: { url: "https://example.com" }, b: { url: "https://example.com" } },
      diagnose: { url: "https://example.com" },
    };
    for (const [name, args] of Object.entries(pages)) {
      for (const odd of ODD) {
        const { got, texts } = await call(name, { ...args, timeout_ms: odd });
        expect(texts.at(-1), `${name} ${odd}`).toContain("`timeout_ms`");
        expect(texts.at(-1), `${name} ${odd}`).toContain("Argument check:");
        const limit = callTimeLimit({ name }, got)!;
        expect(limit.pageWaitMs, `${name} ${odd}`).toBeLessThanOrEqual(2 * 600_000);
      }
    }
  });
});

describe("the call's own limit", () => {
  it("is finite whatever the arguments are", () => {
    for (const odd of ODD) {
      const limits = [
        callTimeLimit({ name: "see" }, { timeout_ms: odd })!,
        callTimeLimit({ name: "act" }, { steps: [{ type: "goto", timeout_ms: odd }, { type: "wait", ms: odd }] })!,
      ];
      for (const limit of limits) {
        expect(limit.pageWaitMs, String(odd)).toBeGreaterThan(0);
        expect(limit.totalMs, String(odd)).toBeLessThanOrEqual(CALL_TIME_MARGIN_MS + 30_000 + 600_000 + 60_000);
      }
    }
  });
});

describe("boundArgs", () => {
  it("copes with arguments that are not what the schema says", () => {
    for (const args of [{ steps: "x" }, { steps: [null, 5, "x"] }, { steps: { ms: 3e9 } }, {}]) {
      expect(boundArgs(real("act"), args)).toEqual({ args, notes: [] });
    }
  });
});
