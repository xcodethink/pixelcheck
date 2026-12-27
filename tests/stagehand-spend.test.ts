/**
 * Stagehand's model calls are checked against the budget and charged.
 *
 * Stagehand calls the model through its own client. Its `act`, `extract`
 * and `observe` calls ran with the daily cap already reached, and what they
 * spent was in no reply, budget or ledger. `meterStagehandCall` checks the
 * budget first and charges the tokens Stagehand's counters grew by.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  BudgetExceededError,
  CostGuard,
  _setCostGuardForTests,
  type CostGuardLimits,
} from "../src/core/cost-guard.js";
import { estimateCost } from "../src/core/llm.js";
import { meterStagehandCall, pricedModelName } from "../src/core/stagehand-spend.js";
// Loaded here and not in the tests: on a slow machine that takes longer than a test may.
import { actTool, MAX_ACT_STEPS } from "../src/mcp/tools/act.js";
import { exploreUrlTool, MAX_EXPLORE_ACTIONS } from "../src/mcp/tools/explore-url.js";

const MODEL = "anthropic/claude-sonnet-4-6";

/** A Stagehand stand-in whose token counters grow by `perCall` on each call. */
function fakeStagehand(perCall: { input: number; output: number }) {
  const used = { input: 0, output: 0 };
  return {
    calls: 0,
    get metrics() {
      return Promise.resolve({ totalPromptTokens: used.input, totalCompletionTokens: used.output });
    },
    async act(): Promise<string> {
      this.calls++;
      used.input += perCall.input;
      used.output += perCall.output;
      return "done";
    },
  };
}

let dir: string;
let guard: CostGuard;

// The URL check resolves names; these tests do not reach the network.
vi.mock("../src/core/url-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/url-guard.js")>()),
  assertSafeUrlResolved: vi.fn(async () => undefined),
}));

function useGuard(limits: Partial<CostGuardLimits>) {
  guard = new CostGuard({ ledgerPath: path.join(dir, "cost-ledger.json"), limits, disabled: false });
  _setCostGuardForTests(guard);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stagehand-spend-"));
  useGuard({ maxRunUsd: 100, maxDailyUsd: 100 });
});

afterEach(() => {
  _setCostGuardForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("meterStagehandCall", () => {
  it("charges the tokens the call used to the run and the daily ledger, and reports their cost", async () => {
    const sh = fakeStagehand({ input: 12_000, output: 400 });
    const spent: number[] = [];
    const out = await meterStagehandCall(sh, MODEL, () => sh.act(), (usd) => spent.push(usd));
    expect(out).toBe("done");
    const usd = estimateCost("claude-sonnet-4-6", 12_000, 400);
    expect(usd).toBeGreaterThan(0);
    expect(spent).toEqual([usd]);
    const snap = guard.snapshot();
    expect(snap.run.usd).toBeCloseTo(usd, 10);
    expect(snap.today.input_tokens).toBe(12_000);
    expect(snap.today.usd).toBeCloseTo(usd, 10);
  });

  it("does not make the call when the daily cap is already reached", async () => {
    useGuard({ maxRunUsd: 100, maxDailyUsd: 0.01 });
    // $0.03 spent today; recording it already reports the cap.
    expect(() => guard.recordUsage("claude-sonnet-4-6", 10_000, 0)).toThrow(BudgetExceededError);
    const sh = fakeStagehand({ input: 12_000, output: 400 });
    await expect(meterStagehandCall(sh, MODEL, () => sh.act())).rejects.toBeInstanceOf(BudgetExceededError);
    expect(sh.calls).toBe(0);
  });

  it("lets the call that reaches the run cap finish, charges it, and refuses the next one", async () => {
    // Each call costs 12,000 x $3/M + 400 x $15/M = $0.042.
    useGuard({ maxRunUsd: 0.05, maxDailyUsd: 100 });
    const sh = fakeStagehand({ input: 12_000, output: 400 });
    await meterStagehandCall(sh, MODEL, () => sh.act());
    // The second call has already acted when its charge crosses the cap:
    // it is reported as done, not as failed.
    await expect(meterStagehandCall(sh, MODEL, () => sh.act())).resolves.toBe("done");
    expect(guard.snapshot().run.usd).toBeCloseTo(2 * estimateCost("claude-sonnet-4-6", 12_000, 400), 10);
    await expect(meterStagehandCall(sh, MODEL, () => sh.act())).rejects.toBeInstanceOf(BudgetExceededError);
    expect(sh.calls).toBe(2);
  });

  it("does not charge a call whose token count could not be read before it", async () => {
    // Earlier calls on this instance used 50,000 prompt tokens; the reading
    // before the call fails and the one after it works.
    const used = { input: 50_000, output: 2_000 };
    let reads = 0;
    const sh = {
      get metrics() {
        reads++;
        if (reads === 1) return Promise.reject(new Error("metrics unavailable"));
        return Promise.resolve({ totalPromptTokens: used.input, totalCompletionTokens: used.output });
      },
      async act(): Promise<string> {
        used.input += 1_000;
        used.output += 50;
        return "done";
      },
    };
    const spent: number[] = [];
    await meterStagehandCall(sh, MODEL, () => sh.act(), (usd) => spent.push(usd));
    expect(spent).toEqual([]);
    expect(guard.snapshot().run.usd).toBe(0);
  });

  it("charges a call that failed and rethrows its own error", async () => {
    const sh = fakeStagehand({ input: 5_000, output: 100 });
    const spent: number[] = [];
    await expect(
      meterStagehandCall(
        sh,
        MODEL,
        async () => {
          await sh.act();
          throw new Error("element not found");
        },
        (usd) => spent.push(usd),
      ),
    ).rejects.toThrow("element not found");
    expect(spent).toHaveLength(1);
    expect(guard.snapshot().run.inputTokens).toBe(5_000);
  });

  it("charges nothing when Stagehand gives no counters", async () => {
    const run = vi.fn(async () => "ok");
    await meterStagehandCall({ metrics: Promise.resolve(undefined) }, MODEL, run);
    expect(run).toHaveBeenCalledOnce();
    expect(guard.snapshot().run.usd).toBe(0);
  });
});

describe("pricedModelName", () => {
  it("drops the provider prefix Stagehand takes", () => {
    expect(pricedModelName("anthropic/claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(pricedModelName("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
  });
});

describe("limits on one call", () => {
  it("act refuses more steps than it runs in one call", async () => {
    const steps = Array.from({ length: MAX_ACT_STEPS + 1 }, () => ({ type: "wait", ms: 1 }));
    await expect(actTool.handler({ url: "https://example.com/", steps })).rejects.toThrow(
      `one act call runs at most ${MAX_ACT_STEPS}`,
    );
  });

  it.each([0, -1, 1.5, 101, 10_000])("explore_url refuses max_actions %s", async (n) => {
    expect(MAX_EXPLORE_ACTIONS).toBe(100);
    await expect(
      exploreUrlTool.handler({ url: "https://example.com/", goal: "find pricing", max_actions: n }),
    ).rejects.toThrow("max_actions must be a whole number from 1 to 100");
  });
});
