/**
 * What running model calls can still cost, shared between processes: two
 * processes cannot pass the daily cap together, and a call that was cut off
 * with its process counts as spent.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BudgetExceededError, CostGuard, type BudgetHold, type LedgerSnapshot } from "../src/core/cost-guard.js";
import { holdsPathFor, readHolds, type HeldCall } from "../src/core/cost-holds.js";
import { ownIdentity, quickState } from "../src/core/process-identity.js";

const MODEL = "claude-sonnet-4-6";
/** $0.30 on this model: 100,000 tokens in at $3 a million. */
const CALL = { model: MODEL, inputTokens: 100_000, outputTokens: 0 };

let dir: string;
let ledgerPath: string;
let holdsPath: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cost-holds-"));
  ledgerPath = path.join(dir, "cost-ledger.json");
  holdsPath = holdsPathFor(ledgerPath);
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  fs.rmSync(dir, { recursive: true, force: true });
});

function guard(maxDailyUsd = 1, now?: () => Date): CostGuard {
  return new CostGuard({ ledgerPath, limits: { maxRunUsd: 100, maxDailyUsd }, disabled: false, now });
}

function refusal(run: () => unknown): BudgetExceededError {
  try {
    run();
  } catch (err) {
    if (err instanceof BudgetExceededError) return err;
    throw err;
  }
  throw new Error("the call was not refused");
}

function spentToday(): number {
  if (!fs.existsSync(ledgerPath)) return 0;
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf-8")) as LedgerSnapshot;
  return ledger.days[new Date().toISOString().slice(0, 10)]?.usd ?? 0;
}

/** A running call of another guard, as it is on file. */
function onFile(change: Partial<HeldCall> = {}): HeldCall {
  return {
    guard: "another",
    ...ownIdentity(),
    day: new Date().toISOString().slice(0, 10),
    until: new Date(Date.now() + 60_000).toISOString(),
    input_tokens: 100_000,
    output_tokens: 0,
    usd: 0.3,
    ...change,
  };
}

function putOnFile(...held: unknown[]): void {
  fs.writeFileSync(holdsPath, JSON.stringify({ schema_version: "1.0.0", held }));
}

/** Run `body` in a process of its own, with `guard` and `CALL` at hand. */
function otherProcess(body: string): { child: ChildProcess; said: (text: string) => Promise<void>; ended: Promise<void> } {
  const script = `
const { CostGuard } = require(${JSON.stringify(path.join(process.cwd(), "dist/core/cost-guard.js"))});
const CALL = ${JSON.stringify(CALL)};
const guard = new CostGuard({ ledgerPath: ${JSON.stringify(ledgerPath)}, limits: { maxRunUsd: 100, maxDailyUsd: 1 }, disabled: false });
(async () => { ${body} })();`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(child);
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  return {
    child,
    said: async (text) => {
      while (!out.includes(text)) await new Promise((r) => setTimeout(r, 10));
    },
    ended: new Promise((resolve) => child.on("exit", () => resolve())),
  };
}

describe("running calls of several processes", () => {
  it("cannot pass the daily cap together, and the budget is free again when they have ended", () => {
    const [one, two] = [guard(), guard()];
    const held = [one.checkBudget(CALL), two.checkBudget(CALL), one.checkBudget(CALL)];

    const err = refusal(() => two.checkBudget(CALL));
    expect(err.kind).toBe("daily-usd");
    expect(err.message).toContain("in any process");
    expect(err.current).toBeCloseTo(0.9, 6);

    held[0]!.release();
    two.checkBudget(CALL).release();
    for (const hold of held) hold.release();
    expect(fs.existsSync(holdsPath)).toBe(false);
  });

  it("count their tokens toward the daily token cap", () => {
    const tokens = (): CostGuard =>
      new CostGuard({ ledgerPath, limits: { maxRunUsd: 100, maxDailyUsd: 100, maxDailyTokens: 150_000 }, disabled: false });
    tokens().checkBudget(CALL);
    expect(refusal(() => tokens().checkBudget(CALL)).kind).toBe("daily-tokens");
  });

  it("do not count toward another process's run cap", () => {
    const small = (): CostGuard => new CostGuard({ ledgerPath, limits: { maxRunUsd: 0.4, maxDailyUsd: 100 }, disabled: false });
    small().checkBudget(CALL);
    expect(() => small().checkBudget(CALL)).not.toThrow();
  });

  it("let one call alone through while any budget is left, as before", () => {
    guard(0.1).checkBudget(CALL).release();
  });

  it("started at the same moment in two processes, spend no more than the cap", async () => {
    // Each wants four calls of $0.30 at once; the cap is $1.
    const body = `
      const send = async () => {
        let hold;
        try { hold = guard.checkBudget(CALL); } catch (err) { if (err.name !== "BudgetExceededError") throw err; return; }
        await new Promise((r) => setTimeout(r, 300));
        try { guard.recordUsage(CALL.model, CALL.inputTokens, CALL.outputTokens); } finally { hold.release(); }
      };
      process.stdout.write("ready");
      await new Promise((r) => process.stdin.once("data", r));
      await Promise.all([1, 2, 3, 4].map(send));
      process.exit(0);`;
    const both = [otherProcess(body), otherProcess(body)];
    await Promise.all(both.map((p) => p.said("ready")));
    for (const p of both) p.child.stdin!.write("go\n");
    await Promise.all(both.map((p) => p.ended));

    expect(both.map((p) => p.child.exitCode)).toEqual([0, 0]);
    expect(spentToday()).toBeCloseTo(0.9, 6);
    expect(fs.existsSync(holdsPath)).toBe(false);
  }, 60_000);
});

describe("a call cut off with its process", () => {
  it("counts as spent, once, at the most it could cost", async () => {
    const other = otherProcess(`guard.checkBudget(CALL); process.stdout.write("held"); setInterval(() => {}, 1000);`);
    await other.said("held");
    guard().checkBudget(CALL).release();
    expect(spentToday()).toBe(0);

    other.child.kill("SIGKILL");
    await other.ended;
    guard().checkBudget(CALL).release();
    guard().checkBudget(CALL).release();

    expect(spentToday()).toBeCloseTo(0.3, 6);
    expect(fs.existsSync(holdsPath)).toBe(false);
  }, 60_000);

  it("is booked on the day it was sent, next to what that day holds", () => {
    fs.writeFileSync(ledgerPath, JSON.stringify({ schema_version: "1.0.0", days: { "2026-06-01": { input_tokens: 1, output_tokens: 2, usd: 1 } } }));
    putOnFile(onFile({ pid: 0, day: "2026-06-01", until: "2026-06-01T10:00:00.000Z", output_tokens: 5 }));
    guard(1, () => new Date("2026-06-02T00:00:00Z")).checkBudget(CALL).release();
    const { days } = JSON.parse(fs.readFileSync(ledgerPath, "utf-8")) as LedgerSnapshot;
    expect(days).toEqual({ "2026-06-01": { input_tokens: 100_001, output_tokens: 7, usd: 1.3 } });
  });

  it("can bring the day to its cap, and then the next call is refused", () => {
    putOnFile(onFile({ pid: 0, until: "2026-01-01T00:00:00.000Z", usd: 1 }));
    expect(refusal(() => guard().checkBudget(CALL)).message).toContain("Cost guard tripped");
    expect(spentToday()).toBe(1);
  });

  it("is booked once when the call that found it is refused", () => {
    putOnFile(onFile({ pid: 0, until: "2026-01-01T00:00:00.000Z", usd: 0.5 }), onFile({ usd: 0.4 }));
    for (const _ of [1, 2]) expect(refusal(() => guard().checkBudget(CALL)).current).toBeCloseTo(0.9, 6);
    expect(spentToday()).toBeCloseTo(0.5, 6);
  });

  it("still counts in this process when the ledger cannot take it", () => {
    putOnFile(onFile({ pid: 0, until: "2026-01-01T00:00:00.000Z", usd: 0.8 }));
    fs.mkdirSync(`${ledgerPath}.${process.pid}.tmp`);
    const here = guard();
    here.checkBudget(CALL).release();
    expect(here.snapshot().today.usd).toBeCloseTo(0.8, 6);
    expect(fs.existsSync(ledgerPath)).toBe(false);
  });
});

describe("an entry whose time is up", () => {
  const past = "2026-01-01T00:00:00.000Z";

  it("no longer counts when its process number is still in use, and is not booked", () => {
    putOnFile(onFile({ usd: 0.9, until: past }));
    const hold = guard().checkBudget(CALL);
    expect(readHolds(holdsPath)).toHaveLength(1);
    expect(readHolds(holdsPath)[0]!.usd).toBeCloseTo(0.3, 6);
    hold.release();
    expect(spentToday()).toBe(0);
  });

  it("counts until then when its process cannot be seen from here", () => {
    putOnFile(onFile({ pid: 0, usd: 0.9 }));
    expect(refusal(() => guard().checkBudget(CALL)).kind).toBe("daily-usd");
    expect(spentToday()).toBe(0);
  });
});

describe("the file of running calls", () => {
  it("is next to the ledger, which keeps its format", () => {
    const here = guard();
    const hold = here.checkBudget(CALL);
    here.recordUsage(MODEL, 10, 10);
    expect(fs.readdirSync(dir).sort()).toEqual(["cost-ledger.held.json", "cost-ledger.json"]);
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, "utf-8")) as LedgerSnapshot;
    expect(Object.keys(ledger)).toEqual(["schema_version", "days"]);
    expect(ledger.schema_version).toBe("1.0.0");
    if (process.platform !== "win32") expect(fs.statSync(holdsPath).mode & 0o777).toBe(0o600);
    hold.release();
  });

  it.each([
    ["/a/ledger.json", "ledger.held.json"],
    ["/a/ledger", "ledger.held.json"],
    ["/a/ledger.txt", "ledger.txt.held.json"],
  ])("for %s is %s", (ledger, expected) => {
    expect(path.basename(holdsPathFor(ledger))).toBe(expected);
  });

  it.each([
    ["is cut off", '{"schema_version":"1.0.0","held":[{'],
    ["is empty", ""],
    ["holds something else", '{"held":"none"}'],
    ["is null", "null"],
  ])("holds nothing when it %s, and the next call puts it right", (_what, content) => {
    fs.writeFileSync(holdsPath, content);
    const hold = guard().checkBudget(CALL);
    expect(readHolds(holdsPath)).toHaveLength(1);
    hold.release();
  });

  it("leaves out entries that make no sense", () => {
    const good = onFile();
    putOnFile(
      good,
      null,
      onFile({ usd: -1 }),
      { ...good, usd: null },
      { ...good, input_tokens: "1" },
      { ...good, output_tokens: -1 },
      { ...good, guard: 1 },
      { ...good, pid: "1" },
      onFile({ day: "today" }),
      onFile({ until: "soon" }),
    );
    expect(readHolds(holdsPath)).toEqual([good]);
  });

  it("that cannot be written leaves the calls of this process held against each other", () => {
    fs.mkdirSync(holdsPath);
    const here = guard();
    const held: BudgetHold[] = [1, 2, 3].map(() => here.checkBudget(CALL));
    expect(refusal(() => here.checkBudget(CALL)).kind).toBe("daily-usd");
    for (const hold of held) hold.release();
    here.checkBudget(CALL).release();
  });

  it("in a folder that cannot be made leaves them held against each other too", () => {
    fs.writeFileSync(path.join(dir, "file"), "");
    ledgerPath = path.join(dir, "file", "cost-ledger.json");
    const here = guard();
    for (let i = 0; i < 3; i++) here.checkBudget(CALL);
    expect(refusal(() => here.checkBudget(CALL)).kind).toBe("daily-usd");
  });

  it("loses an entry its call could not take off at the next call", () => {
    const here = guard();
    const hold = here.checkBudget(CALL);
    const content = fs.readFileSync(holdsPath);
    // A folder in its place: it can neither be read nor removed.
    fs.rmSync(holdsPath);
    fs.mkdirSync(holdsPath);
    hold.release();
    fs.rmdirSync(holdsPath);
    fs.writeFileSync(holdsPath, content);

    const next = here.checkBudget({ ...CALL, inputTokens: 1_000 });
    expect(readHolds(holdsPath).map((call) => call.input_tokens)).toEqual([1_000]);
    next.release();
  });
});

describe("quickState", () => {
  it("says of this process that its number is in use", () => {
    expect(quickState(ownIdentity())).toBe("in use");
  });

  it("says of a process that ended that it is gone", async () => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((resolve) => child.on("exit", resolve));
    // On Linux the boot and the namespace have to be this machine's.
    expect(quickState({ pid: child.pid!, start: ownIdentity().start })).toBe("gone");
  });

  it("says nothing of a record without a process", () => {
    for (const pid of [0, -1, 1.5]) expect(quickState({ pid, start: null })).toBe("unknown");
  });

  it.runIf(process.platform === "linux")("tells a new process under an old number, another boot and another container apart", () => {
    const { pid, start } = ownIdentity();
    const [, boot, namespace, ticks] = start!.split("/");
    expect(quickState({ pid, start: `linux/${boot}/${namespace}/${Number(ticks) - 1}` })).toBe("gone");
    expect(quickState({ pid, start: `linux/other/${namespace}/${ticks}` })).toBe("gone");
    expect(quickState({ pid, start: `linux/${boot}/1/${ticks}` })).toBe("unknown");
    expect(quickState({ pid, start: null })).toBe("unknown");
  });
});
