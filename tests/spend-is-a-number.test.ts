/**
 * What a model call cost is always a number. NaN is written to the ledger
 * as null, and a daily total of null is over no limit, so the daily limit
 * would stop working without a word.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chargedCall } from "../src/core/charged-call.js";
import {
  _setCostGuardForTests,
  BudgetExceededError,
  CostGuard,
  type CostGuardLimits,
} from "../src/core/cost-guard.js";
import { estimateCost } from "../src/core/llm.js";
import { meterStagehandCall } from "../src/core/stagehand-spend.js";

/** Names every object has, and so a plain look-up in the price table finds. */
const INHERITED_NAMES = Object.getOwnPropertyNames(Object.prototype);

const UNPRICED = "a-model-without-a-price";

let dir: string;
let ledgerPath: string;

function guard(limits: Partial<CostGuardLimits> = {}): CostGuard {
  const made = new CostGuard({
    limits: { maxRunUsd: 1e9, maxRunTokens: 1e12, maxDailyUsd: 1e9, maxDailyTokens: 1e12, ...limits },
    ledgerPath,
    disabled: false,
  });
  _setCostGuardForTests(made);
  return made;
}

function today(): { input_tokens: unknown; output_tokens: unknown; usd: unknown } {
  const { days } = JSON.parse(fs.readFileSync(ledgerPath, "utf-8")) as { days: Record<string, never> };
  return days[new Date().toISOString().slice(0, 10)]!;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "spend-number-"));
  ledgerPath = path.join(dir, "cost-ledger.json");
});

afterEach(() => {
  _setCostGuardForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a model named like something every object has", () => {
  it("covers the names the look-up has to survive", () => {
    expect(INHERITED_NAMES).toContain("constructor");
    expect(INHERITED_NAMES).toContain("__proto__");
  });

  it.each(INHERITED_NAMES)("costs what any model without a price costs: %s", (model) => {
    expect(estimateCost(model, 1_000, 1_000)).toBe(estimateCost(UNPRICED, 1_000, 1_000));
  });

  it.each(["constructor", "__proto__"])("leaves the day's spend a number: %s", (model) => {
    const g = guard();
    g.recordUsage("claude-sonnet-4-6", 1_000, 1_000);
    const before = today().usd as number;
    g.recordUsage(model, 1_000, 1_000);
    expect(today().usd).toBeCloseTo(before + estimateCost(UNPRICED, 1_000, 1_000), 10);
    expect(g.snapshot().run.usd).toBe(today().usd);
  });

  it("still reaches the daily limit", () => {
    const g = guard({ maxDailyUsd: 0.05 });
    expect(() => g.recordUsage("constructor", 1_000, 1_000)).toThrow(BudgetExceededError);
    expect(() => g.checkBudget()).toThrow(BudgetExceededError);
  });
});

describe("a token count that is not one", () => {
  const BAD = [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -5_000, "1000"] as unknown as number[];

  it.each(BAD)("never makes the spend something else than a number, or smaller: %s", (bad) => {
    const g = guard();
    g.recordUsage("claude-sonnet-4-6", 1_000, 1_000);
    const before = today().usd as number;
    g.recordUsage("claude-sonnet-4-6", bad, 1_000);
    g.recordUsage("claude-sonnet-4-6", 1_000, bad);
    const day = today();
    expect(day.usd).toBeCloseTo(before * 2, 10);
    expect(day.input_tokens).toBe(2_000);
    expect(day.output_tokens).toBe(2_000);
  });

  it("in a reply charges the most the call could use, and the reply is delivered", async () => {
    guard();
    const request = { model: "claude-sonnet-4-6", max_tokens: 2_000, messages: [{ role: "user", content: "hi" }] };
    const whole = await chargedCall(request, async () => ({ usage: { input_tokens: 7, output_tokens: 3 } }));
    expect(whole.usage).toEqual({ input_tokens: 7, output_tokens: 3 });

    for (const usage of [undefined, null, {}, { input_tokens: 7, output_tokens: null }]) {
      const reply = { usage, answer: "yes" } as unknown as { usage: { input_tokens: number; output_tokens: number } };
      const { response, costUsd, usage: used } = await chargedCall(request, async () => reply);
      expect(response).toBe(reply);
      expect(used.output_tokens).toBe(2_000);
      expect(costUsd).toBeGreaterThanOrEqual(estimateCost(request.model, 0, 2_000));
    }
  });

  it("in Stagehand's metrics leaves the spend a number", async () => {
    guard();
    let calls = 0;
    const stagehand = {
      get metrics() {
        calls++;
        return Promise.resolve({ totalPromptTokens: calls === 1 ? 0 : Number.NaN, totalCompletionTokens: calls === 1 ? 0 : 100 });
      },
    };
    let spent = 0;
    await meterStagehandCall(stagehand, "anthropic/constructor", async () => 1, (usd) => {
      spent += usd;
    });
    expect(spent).toBeGreaterThan(0);
    expect(today().usd).toBe(spent);
  });
});

describe("a day whose spend an earlier version wrote as null", () => {
  function writeDay(entry: unknown): void {
    const day = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(ledgerPath, JSON.stringify({ schema_version: "1.0.0", days: { [day]: entry } }));
  }

  it("counts its tokens at the rate of a model without a price", () => {
    writeDay({ input_tokens: 1_000_000, output_tokens: 100_000, usd: null });
    const g = guard({ maxDailyUsd: 10 });
    expect(g.snapshot().today.usd).toBe(estimateCost(UNPRICED, 1_000_000, 100_000));
    expect(() => g.checkBudget()).toThrow(BudgetExceededError);
  });

  it("is a number again after the next call", () => {
    writeDay({ input_tokens: 1_000, output_tokens: 1_000, usd: null });
    const g = guard();
    g.recordUsage("claude-sonnet-4-6", 1_000, 1_000);
    expect(today().usd).toBeCloseTo(
      estimateCost(UNPRICED, 1_000, 1_000) + estimateCost("claude-sonnet-4-6", 1_000, 1_000),
      10,
    );
  });

  it("does not change a day that is whole", () => {
    writeDay({ input_tokens: 5, output_tokens: 6, usd: 0.5 });
    expect(guard().snapshot().today).toMatchObject({ input_tokens: 5, output_tokens: 6, usd: 0.5 });
  });
});
