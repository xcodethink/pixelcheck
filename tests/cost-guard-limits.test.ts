/**
 * The caps that stop a paid call: what the environment sets them to, and
 * each cap on its own, before a call and after one.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BudgetExceededError, CostGuard, type CostGuardLimits } from "../src/core/cost-guard.js";
import { holdsPathFor } from "../src/core/cost-holds.js";
import { pixelcheckHome } from "../src/core/home-dir.js";

const SONNET = "claude-sonnet-4-6"; // $3 in / $15 out per 1M tokens
const NOW = new Date("2026-04-28T10:00:00Z");
const WIDE: CostGuardLimits = { maxRunUsd: 1e6, maxRunTokens: 1e12, maxDailyUsd: 1e6, maxDailyTokens: 1e12 };

let dir: string;
let ledgerPath: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cost-limits-"));
  ledgerPath = path.join(dir, "ledger.json");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const guardWith = (limits: Partial<CostGuardLimits>): CostGuard =>
  new CostGuard({ ledgerPath, now: () => NOW, limits: { ...WIDE, ...limits } });

function refused(work: () => unknown): BudgetExceededError {
  try {
    work();
  } catch (err) {
    expect(err).toBeInstanceOf(BudgetExceededError);
    return err as BudgetExceededError;
  }
  throw new Error("nothing was refused");
}

describe("the caps the environment sets", () => {
  const NAMES = [
    ["AUDIT_COST_MAX_RUN_USD", "maxRunUsd"],
    ["AUDIT_COST_MAX_RUN_TOKENS", "maxRunTokens"],
    ["AUDIT_COST_MAX_DAILY_USD", "maxDailyUsd"],
    ["AUDIT_COST_MAX_DAILY_TOKENS", "maxDailyTokens"],
  ] as const;

  beforeEach(() => {
    for (const [name] of NAMES) vi.stubEnv(name, "");
  });

  const limits = (): CostGuardLimits => new CostGuard({ ledgerPath }).snapshot().limits;

  it.each(NAMES)("%s is taken as the cap, and 0 allows nothing", (name, cap) => {
    vi.stubEnv(name, "7");
    expect(limits()[cap]).toBe(7);
    vi.stubEnv(name, "0");
    expect(limits()[cap]).toBe(0);
  });

  it.each(NAMES)("%s keeps its default when it is not a number of 0 or more", (name, cap) => {
    const byDefault = limits()[cap];
    expect(byDefault).toBeGreaterThan(0);
    for (const wrong of ["ten", "-1", "Infinity", "NaN"]) {
      vi.stubEnv(name, wrong);
      expect(limits()[cap], wrong).toBe(byDefault);
    }
  });

  it("keeps the ledger where AUDIT_COST_LEDGER_PATH says, and in PixelCheck's folder without it", () => {
    vi.stubEnv("AUDIT_COST_LEDGER_PATH", ledgerPath);
    new CostGuard({ limits: WIDE }).recordUsage(SONNET, 1_000, 0);
    expect(fs.existsSync(ledgerPath)).toBe(true);
    vi.stubEnv("AUDIT_COST_LEDGER_PATH", "");
    expect(new CostGuard().snapshot().ledgerPath).toBe(path.join(pixelcheckHome(), "cost-ledger.json"));
  });
});

describe("each cap on its own", () => {
  it("refuses the next call once the run has used its tokens", () => {
    const guard = guardWith({ maxRunTokens: 1_000 });
    guard.recordUsage(SONNET, 600, 400);
    const err = refused(() => guard.checkBudget());
    expect(err).toMatchObject({ kind: "run-tokens", current: 1_000, limit: 1_000 });
    expect(err.message).toContain("AUDIT_COST_MAX_RUN_TOKENS");
  });

  it("refuses the next call once the day has used its tokens, in a new process too", () => {
    guardWith({}).recordUsage(SONNET, 600, 400);
    const err = refused(() => guardWith({ maxDailyTokens: 1_000 }).checkBudget());
    expect(err).toMatchObject({ kind: "daily-tokens", current: 1_000, limit: 1_000 });
    expect(err.message).toContain("AUDIT_COST_MAX_DAILY_TOKENS");
  });

  it("says so when one call took the day past its tokens, and still books that call", () => {
    const err = refused(() => guardWith({ maxDailyTokens: 1_000 }).recordUsage(SONNET, 900, 200));
    expect(err).toMatchObject({ kind: "daily-tokens", current: 1_100, limit: 1_000 });
    expect(guardWith({}).snapshot().today).toMatchObject({ input_tokens: 900, output_tokens: 200 });
  });

  it("refuses a second call at once when the two could pass the day's tokens together", () => {
    const guard = guardWith({ maxDailyTokens: 1_000 });
    const first = guard.checkBudget({ model: SONNET, inputTokens: 500, outputTokens: 0 });
    const second = { model: SONNET, inputTokens: 400, outputTokens: 200 };
    const err = refused(() => guard.checkBudget(second));
    expect(err.kind).toBe("daily-tokens");
    expect(err.message).toContain("500 tokens is spent or held; this call can use up to 600 tokens");
    first.release();
    guard.checkBudget(second).release();
  });

  it("holds nothing and refuses nothing when the guard is off", () => {
    const guard = new CostGuard({ ledgerPath, disabled: true, limits: { ...WIDE, maxRunUsd: 0 } });
    const hold = guard.checkBudget({ model: SONNET, inputTokens: 1e9, outputTokens: 1e9 });
    hold.release();
    expect(guard._getHeldForTests()).toEqual({ day: { usd: 0, tokens: 0 }, run: { usd: 0, tokens: 0 } });
    expect(fs.existsSync(holdsPathFor(ledgerPath))).toBe(false);
  });
});

describe("a call another process is running", () => {
  const running = (over: Record<string, unknown>): void =>
    fs.writeFileSync(
      holdsPathFor(ledgerPath),
      JSON.stringify({
        schema_version: "1.0.0",
        held: [
          {
            guard: "another",
            pid: process.pid,
            day: "2026-04-28",
            until: "2026-04-28T10:05:00Z",
            input_tokens: 900,
            output_tokens: 0,
            usd: 5,
            ...over,
          },
        ],
      }),
    );
  const planned = { model: SONNET, inputTokens: 200, outputTokens: 0 };

  it("counts toward the day's cap when the entry does not say when its process started", () => {
    running({});
    expect(refused(() => guardWith({ maxDailyTokens: 1_000 }).checkBudget(planned)).kind).toBe("daily-tokens");
  });

  it.each([
    ["a cost that is not a number", { usd: null }],
    ["a cost below 0", { usd: -5 }],
    ["no token count", { input_tokens: "many" }],
    ["no process number", { pid: "7" }],
    ["a day that is not a date", { day: "today" }],
    ["an end that is not a time", { until: "soon" }],
  ])("is not counted, and stops nothing, when its entry has %s", (_what, over) => {
    running(over);
    guardWith({ maxDailyTokens: 1_000 }).checkBudget(planned).release();
  });
});
