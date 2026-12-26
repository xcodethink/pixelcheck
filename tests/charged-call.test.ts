/**
 * What happens to a model call at a spending limit.
 *
 * - A call that has ended is paid for, so its result is delivered even when
 *   it crossed the limit; the next call is refused before it is sent.
 * - Calls running at the same time cannot pass a limit together: each holds
 *   the most it can cost from before it is sent until it has ended.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chargedCall, mostItCanUse } from "../src/core/charged-call.js";
import { runInCallScope } from "../src/core/call-scope.js";
import {
  BudgetExceededError,
  CostGuard,
  _setCostGuardForTests,
  withCostRun,
  type CostGuardLimits,
} from "../src/core/cost-guard.js";
import { meterStagehandCall } from "../src/core/stagehand-spend.js";

// $3 in, $15 out per million tokens.
const MODEL = "claude-sonnet-4-6";
const NO_LIMIT = { maxRunUsd: 1e6, maxRunTokens: 1e12, maxDailyUsd: 1e6, maxDailyTokens: 1e12 };

let dir: string;

function useGuard(limits: Partial<CostGuardLimits>): CostGuard {
  const guard = new CostGuard({
    ledgerPath: path.join(dir, "ledger.json"),
    limits: { ...NO_LIMIT, ...limits },
    disabled: false,
  });
  _setCostGuardForTests(guard);
  return guard;
}

/** A request whose output alone can cost `usd`; its one-word prompt adds next to nothing. */
const requestFor = (usd: number) => ({
  model: MODEL,
  max_tokens: Math.floor((usd * 1e6) / 15) - 10,
  messages: [{ role: "user", content: "hi" }],
});

const reply = (usd: number) => ({ text: "answer", usage: { input_tokens: 0, output_tokens: (usd * 1e6) / 15 } });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-charged-"));
});
afterEach(() => {
  _setCostGuardForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a call that crosses a limit", () => {
  for (const [name, limit] of [
    ["daily", { maxDailyUsd: 1 }],
    ["per-run", { maxRunUsd: 1 }],
  ] as const) {
    it(`the third call crosses the ${name} limit: its result arrives, and the fourth is not sent`, async () => {
      const guard = useGuard(limit);
      const send = vi.fn(async () => reply(0.4));

      await chargedCall(requestFor(0.5), send);
      await chargedCall(requestFor(0.5), send);
      const third = await chargedCall(requestFor(0.5), send);

      expect(third.response.text).toBe("answer");
      expect(third.costUsd).toBeCloseTo(0.4, 6);
      await expect(chargedCall(requestFor(0.5), send)).rejects.toThrow(BudgetExceededError);
      expect(send).toHaveBeenCalledTimes(3);
      expect(guard.snapshot().today.usd).toBeCloseTo(1.2, 6);
      expect(guard.snapshot().run.usd).toBeCloseTo(1.2, 6);
    });
  }
});

describe("calls at the same time", () => {
  for (const [name, limit] of [
    ["daily", { maxDailyUsd: 1 }],
    ["per-run", { maxRunUsd: 1 }],
  ] as const) {
    it(`eight calls that can cost $0.30 each under a $1 ${name} limit: three are sent`, async () => {
      const guard = useGuard(limit);
      const finish: Array<() => void> = [];
      const send = vi.fn(() => new Promise<ReturnType<typeof reply>>((resolve) => finish.push(() => resolve(reply(0.25)))));

      const calls = Array.from({ length: 8 }, () => chargedCall(requestFor(0.3), send));
      const settled = Promise.allSettled(calls);
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(0));
      expect(send).toHaveBeenCalledTimes(3);
      for (const done of finish) done();
      const results = await settled;

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
      const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(refused).toHaveLength(5);
      for (const r of refused) {
        expect(r.reason).toBeInstanceOf(BudgetExceededError);
        expect(String(r.reason.message)).toMatch(/still running/);
        expect(String(r.reason.message).split("\n")[0]!.length).toBeLessThanOrEqual(200);
      }
      expect(guard.snapshot().today.usd).toBeCloseTo(0.75, 6);
      expect(guard._getHeldForTests()).toEqual({ day: { usd: 0, tokens: 0 }, run: { usd: 0, tokens: 0 } });
    });
  }

  it("token limits are held the same way", async () => {
    useGuard({ maxDailyTokens: 1000 });
    const send = vi.fn(async () => ({ usage: { input_tokens: 1, output_tokens: 1 } }));
    const request = { model: MODEL, max_tokens: 400, messages: [] };
    const results = await Promise.allSettled([1, 2, 3].map(() => chargedCall(request, send)));
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
  });

  it("two runs share the daily limit but not the per-run one", async () => {
    useGuard({ maxRunUsd: 0.5 });
    const send = vi.fn(async () => reply(0.1));
    await Promise.all([1, 2, 3].map(() => withCostRun(() => chargedCall(requestFor(0.4), send))));
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("what was held is given back", () => {
  const nothing = { day: { usd: 0, tokens: 0 }, run: { usd: 0, tokens: 0 } };

  it("when the call fails", async () => {
    const guard = useGuard({ maxDailyUsd: 1 });
    const failing = chargedCall(requestFor(0.9), async () => {
      expect(guard._getHeldForTests().day.usd).toBeGreaterThan(0.8);
      throw new Error("the network went away");
    });
    await expect(failing).rejects.toThrow("the network went away");
    expect(guard._getHeldForTests()).toEqual(nothing);
    await expect(chargedCall(requestFor(0.9), async () => reply(0.1))).resolves.toBeDefined();
  });

  it("when the tool call is cancelled, even if the request never ends", async () => {
    const guard = useGuard({ maxDailyUsd: 1 });
    const cancel = new AbortController();
    void runInCallScope(cancel.signal, () => chargedCall(requestFor(0.9), () => new Promise<never>(() => undefined)));
    await vi.waitFor(() => expect(guard._getHeldForTests().day.usd).toBeGreaterThan(0.8));
    cancel.abort();
    expect(guard._getHeldForTests()).toEqual(nothing);
  });

  it("after a Stagehand call, which also holds something while it runs", async () => {
    const guard = useGuard({});
    let used = 0;
    const stagehand = {
      get metrics() {
        return Promise.resolve({ totalPromptTokens: used, totalCompletionTokens: 0 });
      },
    };
    await meterStagehandCall(stagehand, `anthropic/${MODEL}`, async () => {
      expect(guard._getHeldForTests().run.usd).toBeGreaterThan(0);
      used = 1000;
    });
    expect(guard._getHeldForTests()).toEqual(nothing);
    expect(guard.snapshot().run.inputTokens).toBe(1000);
  });
});

describe("the most a request can use", () => {
  it("counts the prompt, the tools and max_tokens, and each image by its largest price, not its bytes", () => {
    const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(2_000_000) } };
    const text = "word ".repeat(1000);
    const most = mostItCanUse({
      model: MODEL,
      max_tokens: 512,
      system: text,
      messages: [{ role: "user", content: [image, { type: "text", text }, { type: "tool_result", content: [image] }] }],
    });
    expect(most.outputTokens).toBe(512);
    // Two images at 4,784 and 10,000 characters of English, about 2,500 tokens.
    expect(most.inputTokens).toBeGreaterThan(2 * 4784 + 2500);
    expect(most.inputTokens).toBeLessThan(2 * 4784 + 6000);
  });

  it("counts Chinese text at more than one token a character", () => {
    const most = mostItCanUse({ model: MODEL, max_tokens: 1, messages: [{ role: "user", content: "\u4ef7".repeat(1000) }] });
    expect(most.inputTokens).toBeGreaterThan(1500);
  });
});
