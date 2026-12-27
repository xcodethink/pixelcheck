/** What a natural-language step is charged when Stagehand counted only some of its tokens, or none. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CostGuard, _setCostGuardForTests } from "../src/core/cost-guard.js";
import { estimateCost } from "../src/core/llm.js";
import { meterStagehandCall } from "../src/core/stagehand-spend.js";

const MODEL = "claude-sonnet-4-6";
let folder: string;
let guard: CostGuard;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "partial-metrics-"));
  guard = new CostGuard({ ledgerPath: path.join(folder, "ledger.json"), limits: { maxRunUsd: 100, maxDailyUsd: 100 }, disabled: false });
  _setCostGuardForTests(guard);
});

afterEach(() => {
  _setCostGuardForTests(null);
  fs.rmSync(folder, { recursive: true, force: true });
});

/** Run a call around which Stagehand's counters read `before` and then `after`. */
async function charged(before: object, after: object) {
  const readings = [before, after];
  const stagehand = {
    get metrics() {
      return Promise.resolve(readings.shift());
    },
  };
  const spent = vi.fn();
  expect(await meterStagehandCall(stagehand as never, MODEL, async () => "done", spent)).toBe("done");
  return { spent: spent.mock.calls.flat(), today: guard.snapshot().today };
}

describe("a natural-language step", () => {
  it("is charged the tokens that were counted, when the other count is missing", async () => {
    const read = await charged({}, { totalPromptTokens: 1_000 });
    expect(read.spent).toEqual([estimateCost(MODEL, 1_000, 0)]);
    const written = await charged({ totalPromptTokens: 1_000 }, { totalPromptTokens: 1_000, totalCompletionTokens: 200 });
    expect(written.spent).toEqual([estimateCost(MODEL, 0, 200)]);
    expect(written.today.usd).toBeCloseTo(estimateCost(MODEL, 1_000, 200), 10);
  });

  it("costs nothing, and writes nothing to the ledger, when it used no tokens", async () => {
    const free = await charged({ totalPromptTokens: 1_000 }, { totalPromptTokens: 1_000 });
    expect(free).toMatchObject({ spent: [], today: { usd: 0, input_tokens: 0, output_tokens: 0 } });
    expect(fs.existsSync(path.join(folder, "ledger.json"))).toBe(false);
  });
});
