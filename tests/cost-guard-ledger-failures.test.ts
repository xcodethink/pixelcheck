import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The daily cap when the spend ledger cannot be written or read.
 *
 * `vi.mock` rather than `vi.spyOn` for node:fs: an ESM module namespace is
 * not configurable. Every fs function passes through to the real one unless
 * a test replaces it.
 */

const warn = vi.hoisted(() => vi.fn());
const debug = vi.hoisted(() => vi.fn());

vi.mock("../src/core/logger.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/logger.js")>(
    "../src/core/logger.js",
  );
  return {
    ...actual,
    getLogger: (name: string) =>
      name === "cost-guard"
        ? { warn, debug, info: vi.fn(), error: vi.fn() }
        : actual.getLogger(name),
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: vi.fn(actual.renameSync),
    openSync: vi.fn(actual.openSync),
    fsyncSync: vi.fn(actual.fsyncSync),
  };
});

const { CostGuard, BudgetExceededError, COST_LEDGER_SCHEMA_VERSION } = await import(
  "../src/core/cost-guard.js"
);

const SONNET = "claude-sonnet-4-6"; // $3 in / $15 out per 1M tokens
// 1000 in + 1000 out on Sonnet = $0.003 + $0.015 = $0.018
const CALL_IN = 1000;
const CALL_OUT = 1000;
const CALL_USD = 0.018;

const FIXED_NOW = new Date("2026-04-28T10:00:00Z");
const NEXT_DAY = new Date("2026-04-29T10:00:00Z");

const realRename = vi.mocked(fs.renameSync).getMockImplementation()!;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cost-guard-fail-"));
  warn.mockClear();
  debug.mockClear();
  vi.mocked(fs.renameSync).mockClear();
  vi.mocked(fs.openSync).mockClear();
  vi.mocked(fs.fsyncSync).mockClear();
  vi.mocked(fs.renameSync).mockImplementation(realRename);
});

afterEach(() => {
  vi.mocked(fs.renameSync).mockImplementation(realRename);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A ledger path whose folder is a regular file, so nothing can be written there. */
function unwritableLedgerPath(): string {
  const blocker = path.join(dir, "blocker");
  fs.writeFileSync(blocker, "a file where the ledger folder should be");
  return path.join(blocker, "ledger.json");
}

function guardAt(ledgerPath: string, maxDailyUsd: number, now = () => FIXED_NOW) {
  return new CostGuard({
    ledgerPath,
    now,
    limits: { maxRunUsd: 1000, maxRunTokens: 1e12, maxDailyUsd, maxDailyTokens: 1e12 },
  });
}

/** Run `calls` check-then-record calls; count those the check let through. */
function runCalls(guard: InstanceType<typeof CostGuard>, calls: number) {
  let started = 0;
  let refused = 0;
  const dailyUsd: number[] = [];
  for (let i = 0; i < calls; i++) {
    try {
      guard.checkBudget();
    } catch (err) {
      expect(err).toBeInstanceOf(BudgetExceededError);
      expect((err as InstanceType<typeof BudgetExceededError>).kind).toBe("daily-usd");
      refused++;
      continue;
    }
    started++;
    try {
      dailyUsd.push(guard.recordUsage(SONNET, CALL_IN, CALL_OUT).dailyUsd);
    } catch (err) {
      // A call that crosses the cap still ran; recordUsage says so by throwing.
      if (!(err instanceof BudgetExceededError)) throw err;
      dailyUsd.push(err.current);
    }
  }
  return { started, refused, dailyUsd };
}

function ledgerWriteWarnings(): unknown[][] {
  return warn.mock.calls.filter((c) => /ledger write failed/.test(String(c[1])));
}

describe("CostGuard — spend the ledger could not be written", () => {
  it("counts toward the daily cap across calls in this process", () => {
    const ledgerPath = unwritableLedgerPath();
    const guard = guardAt(ledgerPath, 0.05);

    const { started, refused, dailyUsd } = runCalls(guard, 5);

    // $0.018 a call against a $0.05 cap: the third call crosses it, the
    // fourth and fifth are refused before they spend.
    expect(started).toBe(3);
    expect(refused).toBe(2);
    expect(dailyUsd[0]).toBeCloseTo(CALL_USD, 9);
    expect(dailyUsd[1]).toBeCloseTo(2 * CALL_USD, 9);
    expect(dailyUsd[2]).toBeCloseTo(3 * CALL_USD, 9);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });

  it("is added to what the ledger already holds for the day", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    fs.writeFileSync(
      ledgerPath,
      JSON.stringify({
        schema_version: COST_LEDGER_SCHEMA_VERSION,
        days: { "2026-04-28": { input_tokens: 0, output_tokens: 0, usd: 0.03 } },
      }),
    );
    const before = fs.readFileSync(ledgerPath, "utf-8");
    // The ledger reads fine, but replacing it fails (a read-only file system).
    vi.mocked(fs.renameSync).mockImplementation((from, to) => {
      if (to === ledgerPath) {
        throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
      }
      return realRename(from, to);
    });
    const guard = guardAt(ledgerPath, 0.05);

    const { started, refused, dailyUsd } = runCalls(guard, 4);

    // $0.03 already spent: $0.048 after one call, $0.066 after the second.
    expect(started).toBe(2);
    expect(refused).toBe(2);
    expect(dailyUsd[0]).toBeCloseTo(0.03 + CALL_USD, 9);
    expect(dailyUsd[1]).toBeCloseTo(0.03 + 2 * CALL_USD, 9);
    expect(guard.snapshot().today.usd).toBeCloseTo(0.03 + 2 * CALL_USD, 9);
    expect(fs.readFileSync(ledgerPath, "utf-8")).toBe(before);
  });

  it("logs the failed write once, not once per call", () => {
    const guard = guardAt(unwritableLedgerPath(), 100);

    runCalls(guard, 3);

    const warnings = ledgerWriteWarnings();
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]![1])).toMatch(/in this process only/);
    expect(String(warnings[0]![1])).not.toMatch(/not bypassed/);
    expect(debug.mock.calls.filter((c) => /ledger write failed/.test(String(c[1])))).toHaveLength(2);
  });

  it("starts again from zero on a new UTC day", () => {
    let now = FIXED_NOW;
    const guard = guardAt(unwritableLedgerPath(), 0.05, () => now);
    runCalls(guard, 3);
    expect(() => guard.checkBudget()).toThrow(BudgetExceededError);

    now = NEXT_DAY;

    expect(() => guard.checkBudget()).not.toThrow();
    expect(guard.snapshot().today.usd).toBe(0);
  });
});

describe("CostGuard — a ledger file that cannot be read", () => {
  /** Six days of history; the day in FIXED_NOW is already at a $50 cap. */
  function ledgerAtCap(): string {
    const days: Record<string, { input_tokens: number; output_tokens: number; usd: number }> = {};
    for (const d of ["23", "24", "25", "26", "27"]) {
      days[`2026-04-${d}`] = { input_tokens: 1000, output_tokens: 1000, usd: 12.5 };
    }
    days["2026-04-28"] = { input_tokens: 1000, output_tokens: 1000, usd: 49.999 };
    return JSON.stringify({ schema_version: COST_LEDGER_SCHEMA_VERSION, days }, null, 2);
  }

  function refusal(guard: InstanceType<typeof CostGuard>): InstanceType<typeof BudgetExceededError> {
    try {
      guard.checkBudget();
    } catch (err) {
      expect(err).toBeInstanceOf(BudgetExceededError);
      return err as InstanceType<typeof BudgetExceededError>;
    }
    throw new Error("checkBudget let the call through");
  }

  const damaged: Array<[string, (whole: string) => string]> = [
    ["empty", () => ""],
    ["cut off halfway", (whole) => whole.slice(0, Math.floor(whole.length / 2))],
    ["not JSON", () => "{ this is not json"],
    ["JSON without daily totals", () => JSON.stringify({ schema_version: COST_LEDGER_SCHEMA_VERSION })],
  ];

  for (const [label, damage] of damaged) {
    it(`refuses the next call when the ledger is ${label}, and names the file`, () => {
      const ledgerPath = path.join(dir, "ledger.json");
      fs.writeFileSync(ledgerPath, damage(ledgerAtCap()));
      const guard = guardAt(ledgerPath, 50);

      const err = refusal(guard);

      expect(err.kind).toBe("daily-usd");
      expect(err.message).toContain(ledgerPath);
      expect(err.message).toMatch(/cannot be read/);
      expect(err.message).toMatch(/move it aside to start a new ledger/i);
      expect(err.message).toMatch(/will then not count/);
    });
  }

  it("does not write over it when a call that already ran is recorded", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    const whole = ledgerAtCap();
    const cut = whole.slice(0, Math.floor(whole.length / 2));
    fs.writeFileSync(ledgerPath, cut);
    const guard = guardAt(ledgerPath, 50);

    // The call ran before the file was damaged; its spend still counts here.
    const r = guard.recordUsage(SONNET, CALL_IN, CALL_OUT);

    expect(r.usd).toBeCloseTo(CALL_USD, 9);
    expect(r.runUsd).toBeCloseTo(CALL_USD, 9);
    expect(guard.snapshot().today.usd).toBeCloseTo(CALL_USD, 9);
    expect(fs.readFileSync(ledgerPath, "utf-8")).toBe(cut);
    expect(vi.mocked(fs.renameSync).mock.calls.some((c) => c[1] === ledgerPath)).toBe(false);
  });

  it("logs that it cannot be read once, not on every refused call", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    fs.writeFileSync(ledgerPath, "");
    const guard = guardAt(ledgerPath, 50);

    refusal(guard);
    refusal(guard);
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);

    const unreadable = warn.mock.calls.filter((c) => /cannot be read/.test(String(c[1])));
    expect(unreadable).toHaveLength(1);
    expect(warn.mock.calls.filter((c) => /starting fresh/.test(String(c[1])))).toHaveLength(0);
  });

  it("starts a new ledger once the file is moved aside, leaving the old one as it was", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    fs.writeFileSync(ledgerPath, "");
    const guard = guardAt(ledgerPath, 50);
    refusal(guard);

    const aside = `${ledgerPath}.damaged`;
    realRename(ledgerPath, aside);

    expect(() => guard.checkBudget()).not.toThrow();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    const fresh = JSON.parse(fs.readFileSync(ledgerPath, "utf-8")) as {
      days: Record<string, { usd: number }>;
    };
    expect(Object.keys(fresh.days)).toEqual(["2026-04-28"]);
    expect(fresh.days["2026-04-28"]!.usd).toBeCloseTo(CALL_USD, 9);
    expect(fs.readFileSync(aside, "utf-8")).toBe("");
  });

  it("a missing ledger is a first run", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    const guard = guardAt(ledgerPath, 50);

    expect(() => guard.checkBudget()).not.toThrow();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    expect(fs.existsSync(ledgerPath)).toBe(true);
  });
});

describe("CostGuard — writing the ledger", () => {
  it("flushes the new file to disk before renaming it over the ledger", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    const guard = guardAt(ledgerPath, 50);

    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);

    const rename = vi.mocked(fs.renameSync);
    const renameIdx = rename.mock.calls.findIndex((c) => c[1] === ledgerPath);
    expect(renameIdx).toBeGreaterThanOrEqual(0);
    const tmp = rename.mock.calls[renameIdx]![0];
    const renameOrder = rename.mock.invocationCallOrder[renameIdx]!;

    const open = vi.mocked(fs.openSync);
    const openIdx = open.mock.calls.findIndex((c) => c[0] === tmp);
    expect(openIdx).toBeGreaterThanOrEqual(0);
    const fd = open.mock.results[openIdx]!.value as number;

    const fsync = vi.mocked(fs.fsyncSync);
    const syncedTmp = fsync.mock.calls
      .map((c, i) => ({ fd: c[0], order: fsync.mock.invocationCallOrder[i]! }))
      .filter((c) => c.fd === fd && c.order < renameOrder);
    expect(syncedTmp).toHaveLength(1);
  });
});
