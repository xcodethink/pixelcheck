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
    writeFileSync: vi.fn(actual.writeFileSync),
    openSync: vi.fn(actual.openSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    readFileSync: vi.fn(actual.readFileSync),
  };
});

const { CostGuard, BudgetExceededError, COST_LEDGER_SCHEMA_VERSION } = await import(
  "../src/core/cost-guard.js"
);
// Loaded here, not inside a test: loading the MCP server takes seconds on a
// slow machine, and inside a test that time counts toward its 5 s limit.
const { thrownToolError } = await import("../src/mcp/server.js");
const { chargedCall } = await import("../src/core/charged-call.js");
const { _setCostGuardForTests, withCostRun } = await import("../src/core/cost-guard.js");
const { describeError } = await import("../src/core/error-text.js");

const SONNET = "claude-sonnet-4-6"; // $3 in / $15 out per 1M tokens
// 1000 in + 1000 out on Sonnet = $0.003 + $0.015 = $0.018
const CALL_IN = 1000;
const CALL_OUT = 1000;
const CALL_USD = 0.018;

const FIXED_NOW = new Date("2026-04-28T10:00:00Z");
const NEXT_DAY = new Date("2026-04-29T10:00:00Z");

const realRename = vi.mocked(fs.renameSync).getMockImplementation()!;
const realRead = vi.mocked(fs.readFileSync).getMockImplementation()!;
const realWrite = vi.mocked(fs.writeFileSync).getMockImplementation()!;

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cost-guard-fail-"));
  warn.mockClear();
  debug.mockClear();
  vi.mocked(fs.renameSync).mockClear();
  vi.mocked(fs.openSync).mockClear();
  vi.mocked(fs.fsyncSync).mockClear();
  vi.mocked(fs.renameSync).mockImplementation(realRename);
  vi.mocked(fs.readFileSync).mockImplementation(realRead);
});

afterEach(() => {
  vi.mocked(fs.renameSync).mockImplementation(realRename);
  vi.mocked(fs.readFileSync).mockImplementation(realRead);
  vi.mocked(fs.writeFileSync).mockImplementation(realWrite);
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

describe("CostGuard — a ledger that can be written again", () => {
  const daysIn = (ledgerPath: string): Record<string, { usd: number; input_tokens: number }> =>
    (JSON.parse(fs.readFileSync(ledgerPath, "utf-8")) as { days: Record<string, { usd: number; input_tokens: number }> }).days;

  /** The disk is full for whatever is written to an open file, as the ledger is. */
  function fillDisk(): void {
    vi.mocked(fs.writeFileSync).mockImplementation((file, ...rest) => {
      if (typeof file === "number") {
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      }
      return realWrite(file, ...rest);
    });
  }
  const freeDisk = (): void => void vi.mocked(fs.writeFileSync).mockImplementation(realWrite);

  it("gets the spend it missed with the next call, once", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    const guard = guardAt(ledgerPath, 100);
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);

    fillDisk();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    expect(daysIn(ledgerPath)["2026-04-28"]!.usd).toBeCloseTo(CALL_USD, 9);
    expect(guard.snapshot().today.usd).toBeCloseTo(3 * CALL_USD, 9);

    freeDisk();
    expect(guard.recordUsage(SONNET, CALL_IN, CALL_OUT).dailyUsd).toBeCloseTo(4 * CALL_USD, 9);
    expect(daysIn(ledgerPath)["2026-04-28"]).toMatchObject({ input_tokens: 4 * CALL_IN });
    expect(daysIn(ledgerPath)["2026-04-28"]!.usd).toBeCloseTo(4 * CALL_USD, 9);

    // Another process now sees all of it, and nothing is counted twice.
    expect(guardAt(ledgerPath, 100).snapshot().today.usd).toBeCloseTo(4 * CALL_USD, 9);
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    expect(daysIn(ledgerPath)["2026-04-28"]!.usd).toBeCloseTo(5 * CALL_USD, 9);
  });

  it("gets it under the day it was spent, also after midnight", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    let now = FIXED_NOW;
    const guard = guardAt(ledgerPath, 100, () => now);
    fillDisk();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    now = NEXT_DAY;
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    expect(guard.snapshot().today.usd).toBeCloseTo(CALL_USD, 9);

    freeDisk();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);

    expect(daysIn(ledgerPath)["2026-04-28"]!.usd).toBeCloseTo(CALL_USD, 9);
    expect(daysIn(ledgerPath)["2026-04-29"]!.usd).toBeCloseTo(2 * CALL_USD, 9);
  });

  it("is not left with a half-written file next to it, and a later failure is reported again", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    const guard = guardAt(ledgerPath, 100);
    fillDisk();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(ledgerWriteWarnings()).toHaveLength(1);

    freeDisk();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    fillDisk();
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    expect(ledgerWriteWarnings()).toHaveLength(2);
  });
});

describe("model calls when the folder of the ledger is read-only", () => {
  // Windows ignores the permissions of a folder, and root may write anywhere.
  const enforced = process.platform !== "win32" && process.getuid?.() !== 0;
  let folder: string;

  beforeEach(() => {
    folder = path.join(dir, "home");
    fs.mkdirSync(folder);
  });
  afterEach(() => {
    _setCostGuardForTests(null);
    fs.chmodSync(folder, 0o700);
  });

  it.runIf(enforced)("give their answer and their cost, count toward the limit, and stop at it", async () => {
    const guard = guardAt(path.join(folder, "ledger.json"), 0.05);
    _setCostGuardForTests(guard);
    fs.chmodSync(folder, 0o500);
    const send = vi.fn(async () => ({ text: "answer", usage: { input_tokens: CALL_IN, output_tokens: CALL_OUT } }));
    const call = () => chargedCall({ model: SONNET, max_tokens: 10, messages: [{ role: "user", content: "hi" }] }, send);

    const costs: number[] = [];
    await withCostRun(async () => {
      for (let i = 0; i < 3; i++) {
        const { response, costUsd } = await call();
        expect(response.text).toBe("answer");
        costs.push(costUsd);
      }
      // $0.054 of $0.05: the third call crossed the limit, and the fourth is not sent.
      await expect(call()).rejects.toMatchObject({ name: "BudgetExceededError", kind: "daily-usd" });
    });

    expect(costs.map((usd) => Number(usd.toFixed(6)))).toEqual([CALL_USD, CALL_USD, CALL_USD]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(guard.snapshot().today.usd).toBeCloseTo(3 * CALL_USD, 9);
    expect(fs.readdirSync(folder)).toEqual([]);
    expect(ledgerWriteWarnings()).toHaveLength(1);

    // Writable again: all of it is on file with the next call that is recorded.
    fs.chmodSync(folder, 0o700);
    expect(() => guard.recordUsage(SONNET, CALL_IN, CALL_OUT)).toThrow(BudgetExceededError);
    const onFile = JSON.parse(fs.readFileSync(path.join(folder, "ledger.json"), "utf-8")) as { days: Record<string, { usd: number }> };
    expect(onFile.days["2026-04-28"]!.usd).toBeCloseTo(4 * CALL_USD, 9);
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

describe("CostGuard — reading the ledger fails", () => {
  function healthyLedger(ledgerPath: string): string {
    const body = JSON.stringify({
      schema_version: COST_LEDGER_SCHEMA_VERSION,
      days: { "2026-04-28": { input_tokens: 0, output_tokens: 0, usd: 1 } },
    });
    fs.writeFileSync(ledgerPath, body);
    return body;
  }

  function eperm(): Error {
    return Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM" });
  }

  it("reads again under the ledger lock after a failed read, and the call goes through", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    healthyLedger(ledgerPath);
    const lockPath = `${ledgerPath}.lock`;
    const lockHeldAtRead: boolean[] = [];
    let failures = 1;
    vi.mocked(fs.readFileSync).mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      if (p === ledgerPath) {
        lockHeldAtRead.push(fs.existsSync(lockPath));
        if (failures-- > 0) throw eperm();
      }
      return (realRead as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(p, o);
    }) as typeof fs.readFileSync);
    const guard = guardAt(ledgerPath, 50);

    expect(() => guard.checkBudget()).not.toThrow();
    // The first read failed without the lock; the second ran holding it.
    expect(lockHeldAtRead).toEqual([false, true]);
    expect(warn.mock.calls.filter((c) => /cannot be read/.test(String(c[1])))).toHaveLength(0);
  });

  it("refuses when the read keeps failing, saying the file could not be read, not that it is damaged", () => {
    const ledgerPath = path.join(dir, "ledger.json");
    const body = healthyLedger(ledgerPath);
    vi.mocked(fs.readFileSync).mockImplementation(((p: fs.PathOrFileDescriptor, o?: unknown) => {
      if (p === ledgerPath) throw eperm();
      return (realRead as (p: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(p, o);
    }) as typeof fs.readFileSync);
    const guard = guardAt(ledgerPath, 50);

    let err: InstanceType<typeof BudgetExceededError> | undefined;
    try {
      guard.checkBudget();
    } catch (e) {
      err = e as InstanceType<typeof BudgetExceededError>;
    }

    expect(err).toBeInstanceOf(BudgetExceededError);
    expect(err!.message).toMatch(/could not be read \(EPERM\)/);
    expect(err!.message).toContain(ledgerPath);
    expect(err!.message).not.toMatch(/move it aside/i);
    expect(err!.message).not.toMatch(/cannot be read|damaged|not valid JSON/);
    expect(Number.isFinite(err!.current)).toBe(true);

    // A call that already ran does not replace the file it could not read.
    guard.recordUsage(SONNET, CALL_IN, CALL_OUT);
    expect(vi.mocked(fs.renameSync).mock.calls.some((c) => c[1] === ledgerPath)).toBe(false);
    vi.mocked(fs.readFileSync).mockImplementation(realRead);
    expect(fs.readFileSync(ledgerPath, "utf-8")).toBe(body);
  });
});

describe("CostGuard — the refusal as a tool reply shows it", () => {
  /** A ledger in a deep folder, so the path alone would fill a first line. */
  function deepLedgerPath(): string {
    const deep = path.join(dir, ...Array.from({ length: 6 }, (_, i) => `a-rather-long-folder-name-${i}`));
    fs.mkdirSync(deep, { recursive: true });
    return path.join(deep, "cost-ledger.json");
  }

  function refusalOf(guard: InstanceType<typeof CostGuard>): unknown {
    try {
      guard.checkBudget();
    } catch (err) {
      return err;
    }
    throw new Error("checkBudget let the call through");
  }

  const cases: Array<[string, (ledgerPath: string) => void, RegExp]> = [
    ["a damaged ledger", (p) => fs.writeFileSync(p, "{ this is not json"), /Move it aside to start a new ledger\.$/],
    [
      "a ledger that cannot be read",
      (p) => {
        fs.writeFileSync(p, "{}");
        vi.mocked(fs.readFileSync).mockImplementation(((f: fs.PathOrFileDescriptor, o?: unknown) => {
          if (f === p) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
          return (realRead as (f: fs.PathOrFileDescriptor, o?: unknown) => string | Buffer)(f, o);
        }) as typeof fs.readFileSync);
      },
      /then retry\.$/,
    ],
  ];

  for (const [label, setUp, firstLineEnd] of cases) {
    it(`${label}: the MCP reply keeps the whole advice and the file, with no NaN`, () => {
      const ledgerPath = deepLedgerPath();
      setUp(ledgerPath);
      const err = refusalOf(guardAt(ledgerPath, 50));

      const text = thrownToolError("explore_url", err).content[0]!.text;
      const [first = "", ...rest] = text.split("\n");
      expect(first.length).toBeLessThanOrEqual(200);
      expect(first).toMatch(firstLineEnd);
      expect(rest.join("\n")).toContain(ledgerPath);
      expect(text).not.toMatch(/NaN/);

      // `see` keeps the first line and the Detail line of describeError.
      const described = describeError(err).split("\n");
      expect(described[0]).toMatch(firstLineEnd);
      expect(described.find((l) => l.startsWith("Detail: "))).toContain(ledgerPath);
      expect(described.join("\n")).not.toMatch(/NaN/);
    });
  }
});
