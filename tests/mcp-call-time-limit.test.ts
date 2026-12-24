/**
 * A tool call's time limit: a call to a tool that takes `timeout_ms` is
 * stopped once the page waits its arguments allow, plus a fixed margin,
 * have passed. Its browser is closed and the reply says why. A call
 * stopped by its limit or cancelled by the client is waited for only
 * briefly, so work that does not see the cancel (a model request
 * Stagehand makes itself) neither holds the reply nor keeps a place in
 * the page-call queue.
 *
 * The server's `tools/call` handler is called directly with a hand-made
 * request context, on a fake clock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeCallToolHandler, ALL_TOOLS } from "../src/mcp/server.js";
import { actTool } from "../src/mcp/tools/act.js";
import { seeTool } from "../src/mcp/tools/see.js";
import {
  CALL_TIME_MARGIN_MS,
  CallTimeLimitError,
  callTimeLimit,
  runWithinCallLimit,
} from "../src/mcp/call-time-limit.js";
import { CallCancelledError, callSignal, STOPPED_WORK_WAIT_MS } from "../src/core/call-scope.js";
import { launchWithBrowserAutoInstall } from "../src/core/browser-install.js";
import type { ToolCallContext, ToolDefinition } from "../src/mcp/registry.js";
import type { ToolContent } from "../src/mcp/result.js";

describe("callTimeLimit", () => {
  it("gives a limit only to the tools that take timeout_ms", () => {
    const limited = ALL_TOOLS.filter((t) => callTimeLimit(t, {}) !== undefined).map((t) => t.name);
    expect(limited.sort()).toEqual(["act", "compare", "diagnose", "extract", "judge", "see"]);
    expect(callTimeLimit({}, { timeout_ms: 1000 })).toBeUndefined();
  });

  it("is timeout_ms (default 30 s) plus the margin", () => {
    expect(callTimeLimit(seeTool, {})).toEqual({
      pageWaitMs: 30_000,
      marginMs: CALL_TIME_MARGIN_MS,
      totalMs: 30_000 + CALL_TIME_MARGIN_MS,
    });
    expect(callTimeLimit(seeTool, { timeout_ms: 5000 })!.totalMs).toBe(5000 + CALL_TIME_MARGIN_MS);
    // A timeout_ms the tools cannot use counts as the default.
    expect(callTimeLimit(seeTool, { timeout_ms: -1 })!.pageWaitMs).toBe(30_000);
    expect(callTimeLimit(seeTool, { timeout_ms: "5000" })!.pageWaitMs).toBe(30_000);
  });

  it("adds what each act step may wait", () => {
    const limit = callTimeLimit(actTool, {
      timeout_ms: 4000,
      steps: [
        { type: "goto", url: "https://example.com", timeout_ms: 1000 },
        { type: "click", selector: "#a" },
        { type: "wait", ms: 2500 },
        { type: "note", goal: "what is shown?" },
      ],
    })!;
    expect(limit.pageWaitMs).toBe(4000 + 1000 + 4000 + 2500 + 4000);
    expect(limit.totalMs).toBe(limit.pageWaitMs + CALL_TIME_MARGIN_MS);
  });

  it("sets no limit when a timeout_ms is 0, which Playwright reads as no limit", () => {
    expect(callTimeLimit(seeTool, { timeout_ms: 0 })!.totalMs).toBe(Number.POSITIVE_INFINITY);
    expect(
      callTimeLimit(actTool, { steps: [{ type: "wait_for", selector: "#a", timeout_ms: 0 }] })!.totalMs,
    ).toBe(Number.POSITIVE_INFINITY);
  });
});

/** A page tool with `timeout_ms` in its schema, as see, act and the rest have. */
function pageTool(handler: ToolDefinition<ToolContent>["handler"]): ToolDefinition<ToolContent> {
  return {
    name: "look",
    description: "look",
    inputSchema: { type: "object", properties: { timeout_ms: { type: "number" } } },
    kind: "primitive",
    cacheable: false,
    costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
    sideEffects: ["navigation"],
    requires: { apiKeys: [], browser: true },
    handler,
  };
}

/** A tool without `timeout_ms` that also opens pages, as audit_url does. */
function auditLikeTool(handler: ToolDefinition<ToolContent>["handler"]): ToolDefinition<ToolContent> {
  return { ...pageTool(handler), name: "audit", inputSchema: { type: "object", properties: {} } };
}

type Reply = { isError?: boolean; content: Array<{ type: string; text: string }> };

function server(tools: ToolDefinition<ToolContent>[]) {
  const handle = makeCallToolHandler(
    { get: (n: string) => tools.find((t) => t.name === n) },
    () => undefined,
    () => null,
    () => null,
  );
  return (name: string, args: Record<string, unknown>, signal = new AbortController().signal) =>
    handle({ method: "tools/call", params: { name, arguments: args } }, {
      signal,
      requestId: 1,
      sendNotification: async () => {},
      sendRequest: async () => ({}) as never,
    } as never) as Promise<Reply>;
}

/** Settles `promise` into a value the test can look at without awaiting it. */
function track<T>(promise: Promise<T>): { settled: () => boolean; value: () => T | undefined } {
  let done = false;
  let value: T | undefined;
  void promise.then((v) => {
    done = true;
    value = v;
  });
  return { settled: () => done, value: () => value };
}

/** Never settles, whatever happens: a model request that does not see the cancel. */
const forever = (): Promise<never> => new Promise<never>(() => {});

describe("a call through the server", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops a call that runs past its limit, closes its browser and says why", async () => {
    const browser = {
      close: vi.fn(async () => undefined),
      once: vi.fn(),
      newContext: vi.fn(),
    };
    let scopeSignal: AbortSignal | undefined;
    let ctxSeen: ToolCallContext | undefined;
    const call = server([
      pageTool(async (_args, ctx) => {
        ctxSeen = ctx;
        scopeSignal = callSignal();
        await launchWithBrowserAutoInstall(async () => browser);
        // The page never answers, and nothing in the call sees the cancel.
        return forever();
      }),
    ]);
    const reply = track(call("look", { timeout_ms: 1000 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(Number.isFinite(ctxSeen!.deadline)).toBe(true);
    expect(scopeSignal!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1000 + CALL_TIME_MARGIN_MS - 1);
    expect(scopeSignal!.aborted).toBe(false);
    expect(browser.close).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(scopeSignal!.aborted).toBe(true);
    expect(scopeSignal!.reason).toBeInstanceOf(CallTimeLimitError);
    expect(browser.close).toHaveBeenCalled();
    expect(reply.settled()).toBe(false);

    // The work does not end; the reply comes once the short wait for it is over.
    await vi.advanceTimersByTimeAsync(STOPPED_WORK_WAIT_MS);
    expect(reply.settled()).toBe(true);
    expect(reply.value()!.isError).toBe(true);
    const text = reply.value()!.content[0]!.text;
    expect(text).toMatch(/^look failed: The call did not finish within 121 s, so it was stopped and its browser closed\./);
    expect(text).toContain("timeout_ms allows (1 s)");
    expect(text).toContain("Retry, or pass a larger timeout_ms.");
  });

  it("replies with the limit, not with what the work returned after it", async () => {
    const call = server([
      pageTool(async (_args, ctx) => {
        // A primitive catches the failure its closed browser causes and
        // returns a result of its own; that result is not the answer.
        await new Promise<void>((resolve) => ctx!.signal.addEventListener("abort", () => resolve()));
        return { content: [{ type: "text", text: "Target page, context or browser has been closed" }] };
      }),
    ]);
    const reply = track(call("look", { timeout_ms: 2000 }));
    await vi.advanceTimersByTimeAsync(2000 + CALL_TIME_MARGIN_MS);
    expect(reply.settled()).toBe(true);
    expect(reply.value()!.isError).toBe(true);
    expect(reply.value()!.content[0]!.text).toMatch(/did not finish within 122 s/);
  });

  it("answers as before when the call ends in time", async () => {
    const call = server([
      pageTool(async () => {
        await new Promise((r) => setTimeout(r, 60_000));
        return { content: [{ type: "text", text: "looked" }] };
      }),
    ]);
    const reply = track(call("look", {}));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reply.value()).toEqual({ content: [{ type: "text", text: "looked" }] });
  });

  it("does not limit a tool that takes no timeout_ms", async () => {
    let scopeSignal: AbortSignal | undefined;
    const call = server([
      auditLikeTool(async () => {
        scopeSignal = callSignal();
        await new Promise((r) => setTimeout(r, 30 * 60_000));
        return { content: [{ type: "text", text: "audited" }] };
      }),
    ]);
    const reply = track(call("audit", {}));
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(scopeSignal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.value()).toEqual({ content: [{ type: "text", text: "audited" }] });
  });

  it("waits only briefly for a cancelled call, and gives its place to the next one", async () => {
    const started: string[] = [];
    const call = server([
      pageTool(async (args) => {
        started.push(String(args.n));
        return forever();
      }),
    ]);
    const first = new AbortController();
    const firstReply = track(call("look", { n: 1 }, first.signal));
    for (const n of [2, 3, 4, 5]) void call("look", { n });
    await vi.advanceTimersByTimeAsync(0);
    // Four calls hold the places; the fifth waits.
    expect(started).toEqual(["1", "2", "3", "4"]);

    first.abort("user pressed Esc");
    await vi.advanceTimersByTimeAsync(STOPPED_WORK_WAIT_MS - 1);
    expect(firstReply.settled()).toBe(false);
    expect(started).toEqual(["1", "2", "3", "4"]);

    await vi.advanceTimersByTimeAsync(1);
    expect(firstReply.settled()).toBe(true);
    expect(firstReply.value()!.content[0]!.text).toMatch(/cancelled/);
    expect(started).toEqual(["1", "2", "3", "4", "5"]);
  });
});

describe("runWithinCallLimit", () => {
  it("returns what a cancelled call's work returned while it was waited for", async () => {
    const controller = new AbortController();
    const ctx = { signal: controller.signal } as ToolCallContext;
    const result = runWithinCallLimit(undefined, ctx, async (c) => {
      await new Promise<void>((resolve) => c.signal.addEventListener("abort", () => resolve()));
      return "stopped";
    });
    controller.abort();
    await expect(result).resolves.toBe("stopped");
  });

  it("throws the cancel when the work does not end", async () => {
    const controller = new AbortController();
    const ctx = { signal: controller.signal } as ToolCallContext;
    const result = runWithinCallLimit(undefined, ctx, forever, 10);
    controller.abort("gone");
    await expect(result).rejects.toBeInstanceOf(CallCancelledError);
  });
});
