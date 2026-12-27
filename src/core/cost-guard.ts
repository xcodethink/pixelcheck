/**
 * Cost guard — process-wide token / USD spending caps with a persistent
 * daily ledger.
 *
 * Two layers of protection:
 *
 *   - per-run    — cap on a single audit / MCP tool invocation.
 *                  resetRun() is called at runner / MCP entry; counters
 *                  are kept in memory for the life of that run.
 *
 *   - per-day    — cap on UTC-day total across every process. Persisted
 *                  to a JSON ledger so concurrent / sequential processes
 *                  share the same wallet.
 *
 * Every model call goes through `chargedCall` or `withBudgetHeld` in
 * charged-call.ts, which does:
 *
 *     const hold = guard.checkBudget(planned);  // throws if a cap is reached
 *     const resp = await client.messages.create(...);
 *     guard.recordUsage(model, in, out);        // throws if this call crossed a cap
 *     hold.release();
 *
 * `planned` is the most the call can cost. It is held until the call has
 * ended, so calls running at the same time cannot pass a cap together. One
 * call alone is held to the older rule: it is sent while any budget is
 * left, so it can end past the cap by its own cost. Refusing it on its
 * largest possible cost would stop work long before a cap is near. What is
 * held is kept in a file next to the ledger (cost-holds.ts), so the calls of
 * several processes cannot pass the daily cap together either. A call that
 * was cut off with its process is booked as spent, at the most it could cost.
 *
 * recordUsage throws after the usage is recorded. charged-call.ts does not
 * pass that on: the call has been paid for, so its result is delivered, and
 * the next call's check refuses.
 *
 * Disabling: set AUDIT_COST_GUARD_DISABLED=1 to make every method a no-op
 * (used by `npm test` so unit tests never touch the real ledger).
 *
 * Ledger schema (versioned via conventions):
 *
 *     {
 *       "schema_version": "1.0.0",
 *       "days": {
 *         "2026-04-28": {
 *           "input_tokens":  12345,
 *           "output_tokens": 6789,
 *           "usd":           0.123
 *         },
 *         ...
 *       }
 *     }
 *
 * The ledger auto-prunes entries older than LEDGER_RETENTION_DAYS at load
 * time so the file never grows unbounded.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { holdsPathFor, newHeldCall, readHolds, sortHolds, writeHolds, type HeldCall } from "./cost-holds.js";
import { estimateCost, UNPRICED_MODEL_RATE } from "./llm.js";
import { withFileLockSync } from "./file-lock.js";
import { pixelcheckHome } from "./home-dir.js";
import { getLogger } from "./logger.js";
import { asTokenCount } from "./token-count.js";

const log = getLogger("cost-guard");

export const COST_LEDGER_SCHEMA_VERSION = "1.0.0";

const LEDGER_RETENTION_DAYS = 30;

/**
 * The lock's own default of 5 s is meant for few callers. Ten and more
 * processes can want the ledger at once; 30 s with its longest pause of
 * 100 ms gives each about 300 tries.
 */
const LEDGER_LOCK_WAIT = { timeoutMs: 30_000 } as const;

const DEFAULT_MAX_RUN_USD = 5.0;
const DEFAULT_MAX_RUN_TOKENS = 10_000_000;
const DEFAULT_MAX_DAILY_USD = 50.0;
const DEFAULT_MAX_DAILY_TOKENS = 100_000_000;

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export type BudgetExceededKind =
  | "run-usd"
  | "run-tokens"
  | "daily-usd"
  | "daily-tokens";

export class BudgetExceededError extends Error {
  constructor(
    public readonly kind: BudgetExceededKind,
    public readonly current: number,
    public readonly limit: number,
    /** Replaces the standard message when a reached cap is not the reason. */
    message?: string,
  ) {
    super(
      message ??
        `Cost guard tripped: ${kind} ${formatValue(kind, current)} ` +
          `exceeds limit ${formatValue(kind, limit)}. ` +
          `Set AUDIT_COST_MAX_${kindEnv(kind)} or AUDIT_COST_GUARD_DISABLED=1 to override.`,
    );
    this.name = "BudgetExceededError";
  }
}

function formatValue(kind: BudgetExceededKind, n: number): string {
  if (kind === "run-usd" || kind === "daily-usd") return `$${n.toFixed(4)}`;
  return `${n.toLocaleString("en-US")} tokens`;
}

function kindEnv(kind: BudgetExceededKind): string {
  return (
    {
      "run-usd": "RUN_USD",
      "run-tokens": "RUN_TOKENS",
      "daily-usd": "DAILY_USD",
      "daily-tokens": "DAILY_TOKENS",
    } as Record<BudgetExceededKind, string>
  )[kind];
}

/** Why a call was not sent although no cap is reached yet. */
function heldMessage(kind: BudgetExceededKind, taken: number, more: number, limit: number): string {
  const running = kind.startsWith("daily") ? "the calls still running, in any process," : "the calls still running";
  return (
    `Cost guard held this call back: with ${running} it could pass the ${kind} limit of ` +
    `${formatValue(kind, limit)}. Retry when they have ended, or raise AUDIT_COST_MAX_${kindEnv(kind)}.\n` +
    `Detail: ${formatValue(kind, taken)} is spent or held; this call can use up to ${formatValue(kind, more)}.`
  );
}

export interface CostGuardLimits {
  maxRunUsd: number;
  maxRunTokens: number;
  maxDailyUsd: number;
  maxDailyTokens: number;
}

export interface DayEntry {
  input_tokens: number;
  output_tokens: number;
  usd: number;
}

export interface LedgerSnapshot {
  schema_version: string;
  days: Record<string, DayEntry>;
}

export interface RunSnapshot {
  startedAt: string;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

/** The most one model call can use. */
export interface PlannedCall {
  model: string;
  inputTokens: number;
  outputTokens: number;
}

/** Budget held for one call; `release` gives it back, once however often it is called. */
export interface BudgetHold {
  release(): void;
}

/** What calls that are still running hold together. */
interface Held {
  usd: number;
  tokens: number;
  calls: number;
}

export interface CostGuardSnapshot {
  disabled: boolean;
  limits: CostGuardLimits;
  run: RunSnapshot;
  today: DayEntry & { date: string };
  ledgerPath: string;
}

export interface CostGuardOptions {
  ledgerPath?: string;
  limits?: Partial<CostGuardLimits>;
  /** Test seam: override the clock used for "today" calculations. */
  now?: () => Date;
  /** Test seam: force-disable persistence. */
  disabled?: boolean;
}

// ─────────────────────────────────────────────────────────────
// Implementation
// ─────────────────────────────────────────────────────────────

function defaultLedgerPath(): string {
  const env = process.env.AUDIT_COST_LEDGER_PATH;
  if (env && env.length > 0) return env;
  return path.join(pixelcheckHome(), "cost-ledger.json");
}

function readEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function defaultLimits(): CostGuardLimits {
  return {
    maxRunUsd: readEnvNumber("AUDIT_COST_MAX_RUN_USD", DEFAULT_MAX_RUN_USD),
    maxRunTokens: readEnvNumber(
      "AUDIT_COST_MAX_RUN_TOKENS",
      DEFAULT_MAX_RUN_TOKENS,
    ),
    maxDailyUsd: readEnvNumber(
      "AUDIT_COST_MAX_DAILY_USD",
      DEFAULT_MAX_DAILY_USD,
    ),
    maxDailyTokens: readEnvNumber(
      "AUDIT_COST_MAX_DAILY_TOKENS",
      DEFAULT_MAX_DAILY_TOKENS,
    ),
  };
}

function isDisabledByEnv(): boolean {
  const v = (process.env.AUDIT_COST_GUARD_DISABLED ?? "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function todayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function emptyDay(): DayEntry {
  return { input_tokens: 0, output_tokens: 0, usd: 0 };
}

/**
 * `usd` when it is a number, else the cost of the tokens at the rate of a
 * model without a price, which no listed model is dearer than. JSON has no
 * NaN: a total that is not a number is written as null, and null is over
 * no limit.
 */
function knownUsd(usd: number, inputTokens: number, outputTokens: number): number {
  if (typeof usd === "number" && Number.isFinite(usd)) return usd;
  return (inputTokens * UNPRICED_MODEL_RATE.in + outputTokens * UNPRICED_MODEL_RATE.out) / 1_000_000;
}

/** A day's totals as numbers. Version 4.0 could write null for one of them. */
function dayTotals(entry: DayEntry | undefined): DayEntry {
  const input_tokens = asTokenCount(entry?.input_tokens) ?? 0;
  const output_tokens = asTokenCount(entry?.output_tokens) ?? 0;
  return { input_tokens, output_tokens, usd: entry ? knownUsd(entry.usd, input_tokens, output_tokens) : 0 };
}

function addDays(a: DayEntry, b: DayEntry): DayEntry {
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    usd: a.usd + b.usd,
  };
}

/** Change what is held. With no call left it is exactly nothing, whatever rounding the sums left behind. */
function addHeld(held: Held, usd: number, tokens: number, calls: number): void {
  held.calls += calls;
  held.usd = held.calls === 0 ? 0 : held.usd + usd;
  held.tokens = held.calls === 0 ? 0 : held.tokens + tokens;
}

function emptyRun(now: Date): RunSnapshot {
  return {
    startedAt: now.toISOString(),
    inputTokens: 0,
    outputTokens: 0,
    usd: 0,
  };
}

/**
 * Why the ledger could not be used: its content is not a ledger
 * (`damaged`), or reading the file failed, which says nothing about its
 * content (`code` is the error code, such as EPERM).
 */
type LedgerFailure =
  | { ok: false; damaged: true; reason: string }
  | { ok: false; damaged: false; code: string };

type LedgerRead = { ok: true; ledger: LedgerSnapshot } | LedgerFailure;

/** Today's totals as far as this process knows them, and why the ledger's are missing, if they are. */
interface TodayRead {
  day: DayEntry;
  unreadable: LedgerFailure | null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Read the ledger. A missing file is a first run. A file that is there but
 * cannot be read or parsed is reported, not treated as empty: it may hold
 * the day's spend and up to 30 days of history, so callers must neither
 * let a call through as if nothing had been spent nor write over it.
 */
function loadLedger(filePath: string): LedgerRead {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ENOTDIR: a folder on the path is a file, so there is no ledger there.
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { ok: true, ledger: { schema_version: COST_LEDGER_SCHEMA_VERSION, days: {} } };
    }
    return {
      ok: false,
      damaged: false,
      code: code ?? (err instanceof Error ? err.name : "an unknown error"),
    };
  }
  if (raw.trim() === "") return { ok: false, damaged: true, reason: "it is empty" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, damaged: true, reason: "it is not valid JSON" };
  }
  if (!isRecord(parsed) || !isRecord(parsed.days)) {
    return { ok: false, damaged: true, reason: "it holds no daily totals" };
  }
  return {
    ok: true,
    ledger: {
      schema_version:
        typeof parsed.schema_version === "string"
          ? parsed.schema_version
          : COST_LEDGER_SCHEMA_VERSION,
      days: parsed.days as Record<string, DayEntry>,
    },
  };
}

/**
 * The refusal's text, in the layout error replies use: a first line short
 * enough not to be cut, saying what happened and what to do, then a
 * `Detail:` line with the file.
 */
function unreadableLedgerMessage(filePath: string, failure: LedgerFailure): string {
  const where = `Detail: ledger ${filePath}, left as it is.`;
  if (failure.damaged) {
    return (
      `Cost guard stopped this call: the spend ledger cannot be read (${failure.reason}), ` +
      `so today's spend is unknown. Move it aside to start a new ledger.\n` +
      `${where} Once it is moved aside, the spend recorded in it will then not ` +
      `count toward the daily cap.`
    );
  }
  return (
    `Cost guard stopped this call: the spend ledger could not be read (${failure.code}), ` +
    `so today's spend is unknown. Check that this process can read the file, then retry.\n` +
    where
  );
}

function pruneLedger(ledger: LedgerSnapshot, now: Date): LedgerSnapshot {
  const cutoff = new Date(now);
  cutoff.setUTCDate(cutoff.getUTCDate() - LEDGER_RETENTION_DAYS);
  const cutoffKey = todayKey(cutoff);
  const kept: Record<string, DayEntry> = {};
  for (const [day, entry] of Object.entries(ledger.days)) {
    if (day >= cutoffKey) kept[day] = entry;
  }
  return { schema_version: ledger.schema_version, days: kept };
}

function writeLedgerAtomic(filePath: string, ledger: LedgerSnapshot): void {
  const dir = path.dirname(filePath);
  // The ledger records what was spent and when; keep it owner-only.
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(ledger, null, 2), "utf-8");
      // Flush the data before the rename puts the file in place: the rename
      // can reach the disk first, and a power loss would then leave an
      // empty ledger.
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // `mode` only applies when the file is created; a leftover temp file keeps
    // its old permissions, and the rename below carries them to the ledger.
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, filePath);
  } catch (err) {
    // On a full disk, what was written of it takes room for nothing.
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The next write replaces it.
    }
    throw err;
  }
}

/**
 * AsyncLocalStorage holding the per-run counters for the currently
 * executing audit / MCP tool call. When set, all checkBudget /
 * recordUsage calls in that async context use THIS object instead of
 * the singleton's fallback `run` field. This is what makes a single
 * MCP server process safely serve concurrent tool calls — each
 * dispatch wraps its work in `withCostRun()` and gets its own private
 * counters.
 *
 * When unset (eg. unit tests that exercise CostGuard directly without
 * a wrapping run scope), `cost-guard.run` falls back to the instance's
 * own field. Behaviour matches the pre-M9-3 API.
 */
const runScope = new AsyncLocalStorage<RunSnapshot>();

/**
 * Run `fn` with a fresh per-run cost-guard counter scope.
 *
 *   await withCostRun(() => runAudit(opts))
 *   await withCostRun(() => mcpToolHandler(args))
 *
 * Inside `fn`, every getCostGuard().checkBudget() / .recordUsage()
 * sees a private RunSnapshot. Sibling calls running in parallel get
 * their own scopes and never interfere.
 */
export function withCostRun<T>(fn: () => T | Promise<T>): Promise<T> {
  const fresh = emptyRun(new Date());
  return Promise.resolve(runScope.run(fresh, fn));
}

/** Test-only: peek at the currently active run scope, if any. */
export function _getActiveRunScopeForTests(): RunSnapshot | undefined {
  return runScope.getStore();
}

export class CostGuard {
  private readonly ledgerPath: string;
  private readonly lockPath: string;
  private limits: CostGuardLimits;
  private readonly now: () => Date;
  private disabled: boolean;
  private fallbackRun: RunSnapshot;
  /**
   * Spend of this process, by day, that could not be written to the ledger.
   * It counts toward the daily cap here, on top of what the ledger holds;
   * other processes do not see it until the ledger can be written again.
   */
  private readonly unwritten = new Map<string, DayEntry>();
  private warnedUnwritten = false;
  private warnedUnreadable = false;
  /** Held by this process's running calls: all of them, and by run. */
  private readonly heldToday: Held = { usd: 0, tokens: 0, calls: 0 };
  private readonly heldByRun = new WeakMap<RunSnapshot, Held>();
  /** The same calls as other processes see them, in the file at `holdsPath`. */
  private readonly holdsPath: string;
  private readonly guardId = randomUUID();
  private readonly shared = new Set<HeldCall>();
  private warnedNotShared = false;

  constructor(opts: CostGuardOptions = {}) {
    this.ledgerPath = opts.ledgerPath ?? defaultLedgerPath();
    this.lockPath = `${this.ledgerPath}.lock`;
    this.holdsPath = holdsPathFor(this.ledgerPath);
    this.limits = { ...defaultLimits(), ...(opts.limits ?? {}) };
    this.now = opts.now ?? (() => new Date());
    this.disabled = opts.disabled ?? isDisabledByEnv();
    this.fallbackRun = emptyRun(this.now());
  }

  /**
   * The active per-run snapshot. Prefers the AsyncLocalStorage scope
   * (set by withCostRun) and falls back to the instance's own field
   * for callers that haven't wrapped themselves in a scope (eg. unit
   * tests exercising the class directly).
   */
  private get run(): RunSnapshot {
    return runScope.getStore() ?? this.fallbackRun;
  }

  /**
   * Reset per-run counters.
   *
   * - With an active withCostRun scope: mutates the scope's snapshot
   *   in place (zeros out the four counter fields, refreshes
   *   startedAt). The scope object identity is preserved so other
   *   refs in the same async context still see the reset.
   * - Without a scope: resets this.fallbackRun (legacy behaviour).
   *
   * Most callers no longer need to call this directly — withCostRun
   * already starts each scope with fresh counters. resetRun() is
   * still wired at runner / MCP entry as a belt-and-suspenders
   * (zeroes the fallback when no scope is active, eg. CLI without
   * MCP wrapping).
   */
  resetRun(): void {
    const fresh = emptyRun(this.now());
    const scope = runScope.getStore();
    if (scope) {
      scope.startedAt = fresh.startedAt;
      scope.inputTokens = fresh.inputTokens;
      scope.outputTokens = fresh.outputTokens;
      scope.usd = fresh.usd;
      return;
    }
    this.fallbackRun = fresh;
  }

  /**
   * Verify spend is below all four caps. Throws BudgetExceededError if
   * already at or over the limit, or if the ledger file is there but cannot
   * be read (today's spend is then unknown).
   *
   * With `planned`, also throws when that call and the ones still running
   * could pass a cap together, and otherwise holds its cost until the
   * returned hold is released. For the daily caps that includes the calls
   * other processes are running.
   */
  checkBudget(): void;
  checkBudget(planned: PlannedCall): BudgetHold;
  checkBudget(planned?: PlannedCall): BudgetHold | void {
    if (this.disabled) return planned ? { release: () => undefined } : undefined;
    const runSnap = this.run;
    if (runSnap.usd >= this.limits.maxRunUsd) {
      throw new BudgetExceededError(
        "run-usd",
        runSnap.usd,
        this.limits.maxRunUsd,
      );
    }
    const runTokens = runSnap.inputTokens + runSnap.outputTokens;
    if (runTokens >= this.limits.maxRunTokens) {
      throw new BudgetExceededError(
        "run-tokens",
        runTokens,
        this.limits.maxRunTokens,
      );
    }
    if (planned) return this.hold(planned, runSnap);
    this.dayUnderCaps(this.readTodayAgainIfRefused());
  }

  /**
   * Today's totals, read again under the lock when the file could not be
   * read: that can happen for a moment while another process replaces it
   * (seen on Windows), and writers replace it while holding the lock.
   */
  private readTodayAgainIfRefused(): TodayRead {
    const first = this.readToday();
    if (!first.unreadable || first.unreadable.damaged) return first;
    try {
      return withFileLockSync(this.lockPath, () => this.readToday());
    } catch {
      // The lock could not be taken: the first read stands.
      return first;
    }
  }

  /** The day that was read. Throws when it is unknown or at a cap. */
  private dayUnderCaps({ day, unreadable }: TodayRead): DayEntry {
    if (unreadable) {
      this.warnUnreadable(unreadable);
      // `current` is the spend this process knows of; the ledger's is unknown.
      throw new BudgetExceededError(
        "daily-usd",
        day.usd,
        this.limits.maxDailyUsd,
        unreadableLedgerMessage(this.ledgerPath, unreadable),
      );
    }
    if (day.usd >= this.limits.maxDailyUsd) {
      throw new BudgetExceededError("daily-usd", day.usd, this.limits.maxDailyUsd);
    }
    const dayTokens = day.input_tokens + day.output_tokens;
    if (dayTokens >= this.limits.maxDailyTokens) {
      throw new BudgetExceededError("daily-tokens", dayTokens, this.limits.maxDailyTokens);
    }
    return day;
  }

  /**
   * Hold what `planned` can cost, or throw when the running calls leave too
   * little for it. Checked and written in one turn at the lock, so of two
   * processes the second sees the first one's call.
   */
  private hold(planned: PlannedCall, run: RunSnapshot): BudgetHold {
    const usd = estimateCost(planned.model, planned.inputTokens, planned.outputTokens);
    const call = newHeldCall(this.guardId, this.now(), {
      input_tokens: planned.inputTokens,
      output_tokens: planned.outputTokens,
      usd,
    });
    try {
      return withFileLockSync(this.lockPath, () => {
        let today = this.dayUnderCaps(this.readToday());
        const others = sortHolds(readHolds(this.holdsPath), this.guardId, this.now());
        if (others.cutOff.length > 0) {
          // Off the file first: booked while still on it, they would be booked again.
          writeHolds(this.holdsPath, [...others.running, ...this.shared]);
          this.bookCutOff(others.cutOff);
          today = this.dayUnderCaps(this.readToday());
        }
        this.refuseWhatCouldPass(call, run, today, others.running);
        writeHolds(this.holdsPath, [...others.running, ...this.shared, call]);
        this.shared.add(call);
        return this.holdHere(call, run);
      }, LEDGER_LOCK_WAIT);
    } catch (err) {
      if (err instanceof BudgetExceededError) throw err;
      // No lock, or the file cannot be written, such as in a read-only
      // folder. The calls of this process are still held against each other.
      this.warnNotShared(err);
      this.refuseWhatCouldPass(call, run, this.dayUnderCaps(this.readTodayAgainIfRefused()), []);
      return this.holdHere(call, run);
    }
  }

  /** Throw when `call` and the calls still running could pass a cap together. */
  private refuseWhatCouldPass(call: HeldCall, run: RunSnapshot, today: DayEntry, others: readonly HeldCall[]): void {
    const tokens = call.input_tokens + call.output_tokens;
    const byRun = this.heldByRun.get(run) ?? { usd: 0, tokens: 0, calls: 0 };
    const byAll = { ...this.heldToday };
    for (const other of others) addHeld(byAll, other.usd, other.input_tokens + other.output_tokens, 1);
    const refuseOver = (kind: BudgetExceededKind, spent: number, held: Held, more: number, limit: number): void => {
      const taken = spent + (kind.endsWith("usd") ? held.usd : held.tokens);
      if (held.calls === 0 || taken + more <= limit) return;
      throw new BudgetExceededError(kind, taken, limit, heldMessage(kind, taken, more, limit));
    };
    refuseOver("run-usd", run.usd, byRun, call.usd, this.limits.maxRunUsd);
    refuseOver("run-tokens", run.inputTokens + run.outputTokens, byRun, tokens, this.limits.maxRunTokens);
    refuseOver("daily-usd", today.usd, byAll, call.usd, this.limits.maxDailyUsd);
    refuseOver("daily-tokens", today.input_tokens + today.output_tokens, byAll, tokens, this.limits.maxDailyTokens);
  }

  /** Count `call` as running in this process until it is released. */
  private holdHere(call: HeldCall, run: RunSnapshot): BudgetHold {
    const tokens = call.input_tokens + call.output_tokens;
    const byRun = this.heldByRun.get(run) ?? { usd: 0, tokens: 0, calls: 0 };
    this.heldByRun.set(run, byRun);
    const both = [byRun, this.heldToday];
    for (const held of both) addHeld(held, call.usd, tokens, 1);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        for (const held of both) addHeld(held, -call.usd, -tokens, -1);
        if (this.shared.delete(call)) this.takeOffFile();
      },
    };
  }

  /** Write which calls of this process are still running. What fails here is put right by the next call. */
  private takeOffFile(): void {
    try {
      withFileLockSync(this.lockPath, () => {
        const others = readHolds(this.holdsPath).filter((call) => call.guard !== this.guardId);
        writeHolds(this.holdsPath, [...others, ...this.shared]);
      });
    } catch (err) {
      log.debug({ filePath: this.holdsPath, err: errorText(err) }, "a call that ended is still on file as running");
    }
  }

  /** Book calls that were cut off with their process as spent. The caller holds the ledger's lock. */
  private bookCutOff(calls: readonly HeldCall[]): void {
    const usd = calls.reduce((sum, call) => sum + call.usd, 0);
    log.warn(
      { calls: calls.length, usd },
      "a process ended during its model calls — the most they can have cost is booked as spent",
    );
    for (const call of calls) {
      try {
        this.addToLedger(call.day, call);
      } catch (err) {
        this.addUnwritten(call.day, call);
        this.warnUnwritten(err);
      }
    }
  }

  /**
   * Add `spend` to a day of the ledger, with what could not be written
   * before, and return the day. The caller holds the ledger's lock for the
   * whole read-modify-write, so that concurrent processes never lose updates.
   */
  private addToLedger(dayKey: string, spend: DayEntry): { day: DayEntry } | { unreadable: LedgerFailure } {
    const read = loadLedger(this.ledgerPath);
    // Never write over a ledger that cannot be read.
    if (!read.ok) return { unreadable: read };
    const ledger = pruneLedger(read.ledger, this.now());
    const add = (key: string, more: DayEntry): DayEntry =>
      (ledger.days[key] = { ...ledger.days[key], ...addDays(dayTotals(ledger.days[key]), more) });
    for (const [key, missing] of this.unwritten) add(key, missing);
    const day = add(dayKey, spend);
    ledger.schema_version = COST_LEDGER_SCHEMA_VERSION;
    writeLedgerAtomic(this.ledgerPath, ledger);
    this.unwritten.clear();
    this.warnedUnwritten = false;
    return { day };
  }

  /**
   * Record an LLM call's usage. Persists to the ledger and bumps in-memory
   * run counters. Throws BudgetExceededError if this call put us over any
   * cap, after recording it (see `chargeCompleted` in charged-call.ts).
   */
  recordUsage(
    model: string,
    input: number,
    output: number,
  ): { usd: number; runUsd: number; dailyUsd: number } {
    const inputTokens = asTokenCount(input) ?? 0;
    const outputTokens = asTokenCount(output) ?? 0;
    const usd = knownUsd(estimateCost(model, inputTokens, outputTokens), inputTokens, outputTokens);
    if (this.disabled) {
      return { usd, runUsd: 0, dailyUsd: 0 };
    }

    const runSnap = this.run;
    // Update run counters (in-memory; per-scope when ALS is active)
    runSnap.inputTokens += inputTokens;
    runSnap.outputTokens += outputTokens;
    runSnap.usd += usd;

    // Update day counter (persistent).
    const dayKey = todayKey(this.now());
    const spend: DayEntry = { input_tokens: inputTokens, output_tokens: outputTokens, usd };
    let written: DayEntry | null = null;
    let unreadable: LedgerFailure | null = null;
    let writeError: unknown;
    try {
      const outcome = withFileLockSync(this.lockPath, () => this.addToLedger(dayKey, spend), LEDGER_LOCK_WAIT);
      if ("day" in outcome) written = outcome.day;
      else unreadable = outcome.unreadable;
    } catch (err) {
      writeError = err;
    }

    let today: DayEntry;
    if (written) {
      today = addDays(written, this.unwrittenOn(dayKey));
    } else {
      // The ledger could not be read, or the write failed (lock timeout,
      // read-only folder, full disk), so this call's spend is not in the
      // ledger. Keep it here, so this process's later checks still count it.
      this.addUnwritten(dayKey, spend);
      if (unreadable !== null) this.warnUnreadable(unreadable);
      else this.warnUnwritten(writeError);
      today = this.readToday().day;
    }
    const dayUsdAfter = today.usd;
    const dayTokensAfter = today.input_tokens + today.output_tokens;

    log.debug(
      {
        model,
        inputTokens,
        outputTokens,
        usd,
        runUsd: runSnap.usd,
        dailyUsd: dayUsdAfter,
      },
      "llm usage recorded",
    );

    // If THIS call crossed a limit, say so. It is recorded by now.
    const runTokens = runSnap.inputTokens + runSnap.outputTokens;
    if (runSnap.usd > this.limits.maxRunUsd) {
      log.warn(
        { runUsd: runSnap.usd, limit: this.limits.maxRunUsd },
        "run usd cap exceeded after this call",
      );
      throw new BudgetExceededError(
        "run-usd",
        runSnap.usd,
        this.limits.maxRunUsd,
      );
    }
    if (runTokens > this.limits.maxRunTokens) {
      log.warn(
        { runTokens, limit: this.limits.maxRunTokens },
        "run token cap exceeded after this call",
      );
      throw new BudgetExceededError(
        "run-tokens",
        runTokens,
        this.limits.maxRunTokens,
      );
    }
    if (dayUsdAfter > this.limits.maxDailyUsd) {
      log.warn(
        { dayUsd: dayUsdAfter, limit: this.limits.maxDailyUsd },
        "daily usd cap exceeded after this call",
      );
      throw new BudgetExceededError(
        "daily-usd",
        dayUsdAfter,
        this.limits.maxDailyUsd,
      );
    }
    if (dayTokensAfter > this.limits.maxDailyTokens) {
      log.warn(
        { dayTokens: dayTokensAfter, limit: this.limits.maxDailyTokens },
        "daily token cap exceeded after this call",
      );
      throw new BudgetExceededError(
        "daily-tokens",
        dayTokensAfter,
        this.limits.maxDailyTokens,
      );
    }

    return { usd, runUsd: runSnap.usd, dailyUsd: dayUsdAfter };
  }

  /**
   * Today's totals without mutating: the ledger's entry plus the spend
   * this process could not write to it. When the ledger cannot be read,
   * `unreadable` says why and `day` holds only this process's unwritten
   * spend.
   */
  private readToday(): TodayRead {
    const dayKey = todayKey(this.now());
    const read = loadLedger(this.ledgerPath);
    const fromLedger = read.ok ? dayTotals(read.ledger.days[dayKey]) : emptyDay();
    return {
      day: addDays(fromLedger, this.unwrittenOn(dayKey)),
      unreadable: read.ok ? null : read,
    };
  }

  private warnUnreadable(failure: LedgerFailure): void {
    if (this.warnedUnreadable) return;
    this.warnedUnreadable = true;
    log.warn(
      {
        filePath: this.ledgerPath,
        reason: failure.damaged ? failure.reason : `reading it failed with ${failure.code}`,
      },
      "ledger cannot be read — it is left as it is, and calls are refused until it can be read",
    );
  }

  private unwrittenOn(dayKey: string): DayEntry {
    return this.unwritten.get(dayKey) ?? emptyDay();
  }

  private addUnwritten(dayKey: string, spend: DayEntry): void {
    this.unwritten.set(dayKey, addDays(this.unwrittenOn(dayKey), spend));
  }

  /** Warn once that other processes do not see what this one is running. */
  private warnNotShared(err: unknown): void {
    if (this.warnedNotShared) return;
    this.warnedNotShared = true;
    log.warn(
      { filePath: this.holdsPath, err: errorText(err) },
      "running calls cannot be shared with other processes — together they can pass the daily cap",
    );
  }

  /** Warn on the first failed write; later failures log at debug level. */
  private warnUnwritten(err: unknown): void {
    const fields = {
      filePath: this.ledgerPath,
      err: errorText(err),
      unwrittenUsd: [...this.unwritten.values()].reduce((sum, day) => sum + day.usd, 0),
    };
    if (this.warnedUnwritten) {
      log.debug(fields, "ledger write failed again");
      return;
    }
    this.warnedUnwritten = true;
    log.warn(
      fields,
      "ledger write failed — spend that is not in the ledger counts toward " +
        "the daily cap in this process only; other processes do not see it " +
        "until the ledger can be written again",
    );
  }

  snapshot(): CostGuardSnapshot {
    const dayKey = todayKey(this.now());
    return {
      disabled: this.disabled,
      limits: { ...this.limits },
      run: { ...this.run },
      today: { date: dayKey, ...this.readToday().day },
      ledgerPath: this.ledgerPath,
    };
  }

  /** Test-only: what running calls hold, in this process and in the current run. */
  _getHeldForTests(): Record<"day" | "run", { usd: number; tokens: number }> {
    const { usd, tokens } = this.heldByRun.get(this.run) ?? { usd: 0, tokens: 0 };
    return { day: { usd: this.heldToday.usd, tokens: this.heldToday.tokens }, run: { usd, tokens } };
  }

  /** Test-only: expose the resolved lockfile path. */
  _getLockPathForTests(): string {
    return this.lockPath;
  }

  /** Test-only: replace limits at runtime. */
  _setLimitsForTests(limits: Partial<CostGuardLimits>): void {
    this.limits = { ...this.limits, ...limits };
  }

  /** Test-only: toggle disabled flag. */
  _setDisabledForTests(disabled: boolean): void {
    this.disabled = disabled;
  }
}

// ─────────────────────────────────────────────────────────────
// Singleton accessor
// ─────────────────────────────────────────────────────────────

let singleton: CostGuard | null = null;

export function getCostGuard(): CostGuard {
  if (!singleton) singleton = new CostGuard();
  return singleton;
}

/** Test-only: replace the singleton with a custom instance. */
export function _setCostGuardForTests(guard: CostGuard | null): void {
  singleton = guard;
}

/** Test-only: clear the singleton (so the next access reads fresh env). */
export function _resetCostGuardForTests(): void {
  singleton = null;
}
