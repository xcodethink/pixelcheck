/**
 * A tool call's time limit: a call to see, act, extract, judge, compare
 * or diagnose is stopped once the page waits its arguments allow, the
 * time each of its model requests may take, and a fixed margin have
 * passed. Its browser is closed and the reply says why. A slow model
 * answer that arrives within the request's own limits is not cut off. A
 * call stopped by its limit or cancelled by the client is waited for only
 * briefly, so work that does not see the cancel (a model request
 * Stagehand makes itself) neither holds the reply nor keeps a place in
 * the page-call queue.
 *
 * The server's `tools/call` handler is called directly with a hand-made
 * request context, on a fake clock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeCallToolHandler, ALL_TOOLS } from "../src/mcp/server.js";
import { argProblems } from "../src/mcp/arg-check.js";
import {
  CALL_TIME_MARGIN_MS,
  CallTimeLimitError,
  RETRY_WAIT_ALLOWANCE_MS,
  callTimeLimit,
  modelRequestAllowanceMs,
  runWithinCallLimit,
} from "../src/mcp/call-time-limit.js";
import { CallCancelledError, callSignal, STOPPED_WORK_WAIT_MS } from "../src/core/call-scope.js";
import { getAnthropicClient, LLM_MAX_RETRIES, llmTimeoutMs } from "../src/core/llm.js";
import { launchWithBrowserAutoInstall } from "../src/core/browser-install.js";
import type { ToolCallContext, ToolDefinition } from "../src/mcp/registry.js";
import type { ToolContent } from "../src/mcp/result.js";

/** The time the limit gives one model request by default: 3 attempts of 120 s and 2 waits. */
const REQUEST_MS = 3 * 120_000 + 2 * RETRY_WAIT_ALLOWANCE_MS;

const limitOf = (name: string, args: Record<string, unknown> = {}) => callTimeLimit({ name }, args);

describe("callTimeLimit", () => {
  beforeEach(() => {
    // With a key a model does the judging; without one no request is counted.
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("limits see, act, extract, judge, compare and diagnose, and no other tool", () => {
    const limited = ALL_TOOLS.filter((t) => callTimeLimit(t, {}) !== undefined).map((t) => t.name);
    expect(limited.sort()).toEqual(["act", "compare", "diagnose", "extract", "judge", "see"]);
    expect(limitOf("audit_url", { timeout_ms: 1000 })).toBeUndefined();
    expect(limitOf("toString")).toBeUndefined();
  });

  it("gives each model request the attempts the model client makes, each up to the model timeout", () => {
    expect(modelRequestAllowanceMs()).toBe(REQUEST_MS);
    expect(modelRequestAllowanceMs()).toBe(
      llmTimeoutMs() * (LLM_MAX_RETRIES + 1) + LLM_MAX_RETRIES * RETRY_WAIT_ALLOWANCE_MS,
    );
    vi.stubEnv("PIXELCHECK_LLM_TIMEOUT_MS", "200000");
    expect(modelRequestAllowanceMs()).toBe(3 * 200_000 + 2 * RETRY_WAIT_ALLOWANCE_MS);
    expect(limitOf("judge", { url: "https://example.com" })!.modelRequestMs).toBe(
      3 * 200_000 + 2 * RETRY_WAIT_ALLOWANCE_MS,
    );
  });

  it("counts the retries the model client is made with", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key-not-real");
    const client = getAnthropicClient();
    expect(client.maxRetries).toBe(LLM_MAX_RETRIES);
    expect(client.timeout).toBe(llmTimeoutMs());
  });

  it("see: one page, and two model requests only when there is a goal", () => {
    expect(limitOf("see")).toEqual({
      pageWaitMs: 30_000,
      modelRequests: 0,
      modelRequestMs: REQUEST_MS,
      marginMs: CALL_TIME_MARGIN_MS,
      totalMs: 30_000 + CALL_TIME_MARGIN_MS,
    });
    expect(limitOf("see", { goal: "Is there a cart?" })).toMatchObject({
      pageWaitMs: 30_000,
      modelRequests: 2,
      totalMs: 30_000 + 2 * REQUEST_MS + CALL_TIME_MARGIN_MS,
    });
    expect(limitOf("see", { goal: "" })!.modelRequests).toBe(0);
    expect(limitOf("see", { timeout_ms: 5000 })!.totalMs).toBe(5000 + CALL_TIME_MARGIN_MS);
    // One out of range counts as the nearest accepted value, which is what
    // the tool is given; one that is no number counts as the default.
    expect(limitOf("see", { timeout_ms: -1 })!.pageWaitMs).toBe(100);
    expect(limitOf("see", { timeout_ms: "5000" })!.pageWaitMs).toBe(30_000);
  });

  it("counts no model request when the AI that calls the tool judges", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const sides = { a: { url: "https://a.example" }, b: { url: "https://b.example" } };
    const url = "https://example.com";
    for (const [name, args, pages] of [
      ["see", { url, goal: "Is there a cart?" }, 1],
      ["judge", { url }, 1],
      ["compare", sides, 2],
      ["diagnose", { url }, 1],
      ["extract", { url }, 1],
    ] as const) {
      expect(limitOf(name, args), name).toMatchObject({
        pageWaitMs: pages * 30_000,
        modelRequests: 0,
        totalMs: pages * 30_000 + CALL_TIME_MARGIN_MS,
      });
    }
    // The call decides over the environment.
    expect(limitOf("judge", { url, judge_by: "model" })!.modelRequests).toBe(1);
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
    expect(limitOf("judge", { url, judge_by: "caller" })!.modelRequests).toBe(0);
  });

  it("counts the wait for a wait_for selector after the load", () => {
    expect(limitOf("see", { wait_for: "#main" })!.pageWaitMs).toBe(60_000);
    expect(limitOf("see", { wait_for: "networkidle" })!.pageWaitMs).toBe(30_000);
    expect(limitOf("diagnose", { wait_for: ".ready", timeout_ms: 1000 })!.pageWaitMs).toBe(2000);
  });

  it("judge: one page and one model request; a capture opens no page", () => {
    expect(limitOf("judge", { url: "https://example.com" })).toMatchObject({
      pageWaitMs: 30_000,
      modelRequests: 1,
      totalMs: 30_000 + REQUEST_MS + CALL_TIME_MARGIN_MS,
    });
    expect(limitOf("judge", { capture: { screenshot_path: "/tmp/x.png" } })).toMatchObject({
      pageWaitMs: 0,
      modelRequests: 1,
    });
  });

  it("diagnose and extract: one page and two model requests", () => {
    for (const name of ["diagnose", "extract"]) {
      expect(limitOf(name, { url: "https://example.com" })).toMatchObject({
        pageWaitMs: 30_000,
        modelRequests: 2,
        totalMs: 30_000 + 2 * REQUEST_MS + CALL_TIME_MARGIN_MS,
      });
    }
  });

  it("compare: a page for each side and three model requests, one in fast mode", () => {
    const sides = { a: { url: "https://a.example" }, b: { url: "https://b.example" } };
    expect(limitOf("compare", sides)).toMatchObject({
      pageWaitMs: 60_000,
      modelRequests: 3,
      totalMs: 60_000 + 3 * REQUEST_MS + CALL_TIME_MARGIN_MS,
    });
    expect(limitOf("compare", { ...sides, mode: "fast" })!.modelRequests).toBe(1);
    expect(limitOf("compare", { ...sides, mode: "double_blind" })!.modelRequests).toBe(3);
    expect(
      limitOf("compare", { a: { capture: { screenshot_path: "/tmp/a.png" } }, b: sides.b })!.pageWaitMs,
    ).toBe(30_000);
    expect(limitOf("compare", { ...sides, wait_for: "#main", timeout_ms: 1000 })!.pageWaitMs).toBe(4000);
  });

  it("act: the page, what each step may wait, and the model requests of note and act steps", () => {
    const limit = limitOf("act", {
      timeout_ms: 4000,
      steps: [
        { type: "goto", url: "https://example.com", timeout_ms: 1000, wait_for: "#loaded" },
        { type: "click", selector: "#a" },
        { type: "wait", ms: 2500 },
        { type: "note", goal: "what is shown?" },
        { type: "act", instruction: "open the menu" },
        { type: "scroll", selector: "#footer" },
        { type: "scroll", selector: "#footer", timeout_ms: 500 },
        { type: "scroll", to_bottom: true },
      ],
    })!;
    expect(limit.pageWaitMs).toBe(4000 + 2 * 1000 + 4000 + 2500 + 4000 + 4000 + 4000 + 500 + 4000);
    expect(limit.modelRequests).toBe(1 + 4);
    expect(limit.totalMs).toBe(limit.pageWaitMs + 5 * REQUEST_MS + CALL_TIME_MARGIN_MS);
  });

  it("keeps a limit when a page wait is 0, which Playwright would read as no limit", () => {
    expect(limitOf("see", { timeout_ms: 0 })!.totalMs).toBe(100 + CALL_TIME_MARGIN_MS);
    expect(
      limitOf("act", { steps: [{ type: "wait_for", selector: "#a", timeout_ms: 0 }] })!.totalMs,
    ).toBe(30_000 + 100 + CALL_TIME_MARGIN_MS);
    // A judgment of a capture opens no page, so it keeps its limit.
    expect(limitOf("judge", { capture: {}, timeout_ms: 0 })!.totalMs).toBe(REQUEST_MS + CALL_TIME_MARGIN_MS);
  });

  it("keeps the limit when a step that drops its own timeout_ms is given 0", () => {
    for (const step of [
      { type: "screenshot" },
      { type: "act", instruction: "open the menu" },
      { type: "note", goal: "what is shown?" },
    ]) {
      const limit = limitOf("act", { steps: [{ ...step, timeout_ms: 0 }] })!;
      expect(limit.totalMs, step.type).toBe(limitOf("act", { steps: [step] })!.totalMs);
      expect(Number.isFinite(limit.totalMs), step.type).toBe(true);
    }
  });

  it("gives a press its own timeout_ms, or the call's when it has none", () => {
    const press = { type: "press", key: "Enter", selector: "#q" };
    expect(limitOf("act", { timeout_ms: 20_000, steps: [press] })!.pageWaitMs).toBe(20_000 + 20_000);
    expect(limitOf("act", { timeout_ms: 20_000, steps: [{ ...press, timeout_ms: 1000 }] })!.pageWaitMs).toBe(
      20_000 + 1000,
    );
  });

  it("counts a step's own timeout_ms exactly where the argument check does not call it ignored", () => {
    const actTool = ALL_TOOLS.find((t) => t.name === "act")!;
    const kinds = (actTool.inputSchema as { properties: { steps: { items: { properties: { type: { enum: string[] } } } } } })
      .properties.steps.items.properties.type.enum;
    for (const type of kinds) {
      const args = { url: "https://example.com", steps: [{ type, timeout_ms: 1234 }] };
      const ignored = argProblems(actTool, args).some((p) => p.startsWith("`steps[0].timeout_ms` is not used"));
      const without = limitOf("act", { ...args, steps: [{ type }] })!;
      expect(limitOf("act", args)!.totalMs === without.totalMs - 30_000 + 1234, type).toBe(!ignored);
    }
  });

  it("counts no page for a judge or compare side whose usable capture wins over its URL", () => {
    const capture = { url_final: "https://example.com/", title: "Example", screenshot_path: "/tmp/x.png" };
    const both = { url: "https://example.com", capture };
    expect(limitOf("judge", { ...both, timeout_ms: 0 })).toMatchObject({
      pageWaitMs: 0,
      totalMs: REQUEST_MS + CALL_TIME_MARGIN_MS,
    });
    expect(limitOf("compare", { a: both, b: both, timeout_ms: 0 })!.totalMs).toBe(
      3 * REQUEST_MS + CALL_TIME_MARGIN_MS,
    );
    expect(limitOf("compare", { a: both, b: { url: "https://b.example" } })!.pageWaitMs).toBe(30_000);
    // A capture the tool cannot use does not win: the URL is opened.
    const unusable = { url: "https://example.com", capture: { url_final: "https://example.com/" } };
    expect(limitOf("judge", unusable)!.pageWaitMs).toBe(30_000);
    expect(limitOf("compare", { a: unusable, b: unusable })!.pageWaitMs).toBe(60_000);
  });

  it("says what the limit is made of", () => {
    const sides = { a: { url: "https://a.example" }, b: { url: "https://b.example" } };
    expect(new CallTimeLimitError(limitOf("compare", sides)!).message).toBe(
      "The call did not finish within 1308 s, so it was stopped and its browser closed.\n" +
        "The limit is the page waits its timeout_ms allows (60 s), 376 s for each of its 3 model requests " +
        "(3 attempts of up to PIXELCHECK_LLM_TIMEOUT_MS each), and 120 s to start and close the browser and read the page. " +
        "A page that keeps running a script can hold a call this long. Retry, or pass a larger timeout_ms.",
    );
    expect(new CallTimeLimitError(limitOf("judge", { url: "https://example.com" })!).message).toContain(
      "376 s for its model request (3 attempts",
    );
  });
});

/** A page tool with a time limit: one of see, act and the rest, with its real schema and a fake handler. */
function pageTool(
  handler: ToolDefinition<ToolContent>["handler"],
  name = "see",
): ToolDefinition<ToolContent> {
  return {
    name,
    description: name,
    inputSchema: ALL_TOOLS.find((t) => t.name === name)!.inputSchema,
    kind: "primitive",
    cacheable: false,
    costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
    sideEffects: ["navigation"],
    requires: { apiKeys: [], browser: true },
    handler,
  };
}

/** A tool without a time limit that also opens pages, as audit_url does. */
function auditLikeTool(handler: ToolDefinition<ToolContent>["handler"]): ToolDefinition<ToolContent> {
  return { ...pageTool(handler, "audit_url"), inputSchema: { type: "object", properties: { wait: { type: "boolean" } } } };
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A model request that takes three attempts: two that time out, and one that answers just in time. */
const SLOW_REQUEST_MS = 120_000 + 500 + 120_000 + 1000 + 119_999;
async function slowModelRequest(): Promise<void> {
  await sleep(120_000);
  await sleep(500);
  await sleep(120_000);
  await sleep(1000);
  await sleep(119_999);
}

describe("a call through the server", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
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
    const reply = track(call("see", { url: "https://example.com", timeout_ms: 1000 }));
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
    expect(text).toMatch(/^see failed: The call did not finish within 121 s, so it was stopped and its browser closed\./);
    expect(text).toContain("timeout_ms allows (1 s) plus 120 s to start and close the browser and read the page.");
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
    const reply = track(call("see", { url: "https://example.com", timeout_ms: 2000 }));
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
    const reply = track(call("see", { url: "https://example.com" }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reply.value()).toEqual({ content: [{ type: "text", text: "looked" }] });
  });

  it("does not limit a tool without a time limit, such as audit_url", async () => {
    let scopeSignal: AbortSignal | undefined;
    const call = server([
      auditLikeTool(async () => {
        scopeSignal = callSignal();
        await new Promise((r) => setTimeout(r, 30 * 60_000));
        return { content: [{ type: "text", text: "audited" }] };
      }),
    ]);
    // With `wait` it replies when it is done; without, a job goes on after the first reply (mcp-jobs.test.ts).
    const reply = track(call("audit_url", { wait: true }));
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1);
    expect(scopeSignal!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.value()).toEqual({ content: [{ type: "text", text: "audited" }] });
  });

  it("does not stop a judge whose model request is slow but within its own limits", async () => {
    let scopeSignal: AbortSignal | undefined;
    const call = server([
      pageTool(async () => {
        scopeSignal = callSignal();
        await sleep(30_000); // the page, up to timeout_ms
        // The model request: two attempts run to the model timeout, the
        // client waits before each retry, and the third answers just in time.
        await slowModelRequest();
        return { content: [{ type: "text", text: "judged" }] };
      }, "judge"),
    ]);
    const reply = track(call("judge", { url: "https://example.com" }));
    await vi.advanceTimersByTimeAsync(30_000 + SLOW_REQUEST_MS);
    expect(scopeSignal!.aborted).toBe(false);
    expect(reply.value()).toEqual({ content: [{ type: "text", text: "judged" }] });
  });

  it("does not stop a compare whose three model requests are all slow", async () => {
    let scopeSignal: AbortSignal | undefined;
    const call = server([
      pageTool(async () => {
        scopeSignal = callSignal();
        // Each side: its page, then its judgment; the sides run together.
        await Promise.all([1, 2].map(async () => {
          await sleep(30_000);
          await slowModelRequest();
        }));
        await slowModelRequest(); // the comparison
        return { content: [{ type: "text", text: "compared" }] };
      }, "compare"),
    ]);
    const reply = track(call("compare", { a: { url: "https://a.example" }, b: { url: "https://b.example" } }));
    await vi.advanceTimersByTimeAsync(30_000 + 2 * SLOW_REQUEST_MS);
    expect(scopeSignal!.aborted).toBe(false);
    expect(reply.value()).toEqual({ content: [{ type: "text", text: "compared" }] });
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
    const firstReply = track(call("see", { n: 1 }, first.signal));
    for (const n of [2, 3, 4, 5]) void call("see", { n });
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
