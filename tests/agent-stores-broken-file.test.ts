/**
 * A plan cache or agent memory file that cannot be used does not fail the
 * audit unit that uses it.
 *
 * Both stores only save planning time and money. When the file is not a
 * database, is damaged, or was written by a newer version, the methods the
 * autonomous loop calls return what they would with the store turned off,
 * and a warning names the file. A file that is not a readable database is
 * moved aside (`<file>.corrupt-<time>`) and a new one started; a file a
 * newer version wrote is left as it is.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";

import { PlanCache, type CacheKeyInput } from "../src/agent/plan-cache.js";
import { AgentMemory } from "../src/agent/memory.js";
import type { Plan } from "../src/agent/planner.js";
import type { Persona } from "../src/core/types.js";
import { getLogger } from "../src/core/logger.js";

const persona: Persona = {
  id: "p",
  display_name: "P",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "America/New_York",
  device_class: "desktop",
  payment_tier: "free",
  mental_model: "",
  critical_concerns: [],
};

function keyInput(i = 0): CacheKeyInput {
  return { scenario_id: `s-${i}`, persona, start_url: "https://example.com/", dom_skeleton: "abc" };
}

function plan(pad = ""): Plan {
  return {
    id: "plan-1",
    created_at: new Date().toISOString(),
    reasoning: `test plan ${pad}`,
    steps: [{ index: 0, action_type: "visit", instruction: "go home", reasoning: "", targets_criteria: [] }],
  };
}

const fact = { host: "example.com", persona_class: "US|desktop|free" };

let dir: string;
let dbPath: string;
let warns: Array<ReturnType<typeof vi.spyOn>>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-stores-broken-"));
  dbPath = path.join(dir, "store.db");
  warns = [vi.spyOn(getLogger("plan-cache"), "warn"), vi.spyOn(getLogger("agent-memory"), "warn")];
});

afterEach(() => {
  for (const w of warns) w.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Each warning logged, as its fields. */
function warnings(): Array<{ filePath?: unknown; movedTo?: unknown }> {
  return warns.flatMap((w) => w.mock.calls.map((call: unknown[]) => call[0] as { filePath?: unknown; movedTo?: unknown }));
}

function asideFiles(): string[] {
  return fs.readdirSync(dir).filter((f) => /^store\.db\.corrupt-/.test(f));
}

function writeNotADatabase(): void {
  fs.writeFileSync(dbPath, "This is not a SQLite database. ".repeat(20));
}

function writeNewerVersion(): void {
  const db = new Database(dbPath);
  db.pragma("user_version = 99");
  db.close();
}

/**
 * Overwrite every page past the first: the file still opens (the header
 * and schema are on page 1), and the first read of a table or index fails.
 */
function damage(): void {
  const db = new Database(dbPath);
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  const fd = fs.openSync(dbPath, "r+");
  const size = fs.fstatSync(fd).size;
  expect(size).toBeGreaterThan(8192);
  const junk = Buffer.alloc(size - 4096, 0xa5);
  fs.writeSync(fd, junk, 0, junk.length, 4096);
  fs.closeSync(fd);
}

describe("plan cache", () => {
  /** What the autonomous loop calls on a unit, in its order. */
  function useLikeAUnit(cache: PlanCache): ReturnType<PlanCache["lookup"]> {
    const hit = cache.lookup(keyInput());
    cache.store(keyInput(), plan());
    cache.recordOutcome(PlanCache.makeKey(keyInput()), true);
    cache.close();
    return hit;
  }

  it("a file that is not a database: moved aside, a new one started", () => {
    writeNotADatabase();
    const cache = new PlanCache({ dbPath });
    expect(() => useLikeAUnit(cache)).not.toThrow();

    const aside = asideFiles();
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, aside[0]!), "utf-8")).toContain("This is not a SQLite database.");
    expect(warnings()).toContainEqual(expect.objectContaining({ filePath: dbPath, movedTo: path.join(dir, aside[0]!) }));

    // The new file works: the plan stored above is found.
    const again = new PlanCache({ dbPath });
    expect(again.lookup(keyInput())?.plan.id).toBe("plan-1");
    again.close();
  });

  it("a damaged file: the lookup misses, the file is moved aside and a new one started", () => {
    const seed = new PlanCache({ dbPath });
    for (let i = 1; i <= 300; i++) seed.store(keyInput(i), plan("x".repeat(500)));
    seed.close();
    damage();

    const cache = new PlanCache({ dbPath });
    let hit: ReturnType<PlanCache["lookup"]>;
    expect(() => {
      hit = useLikeAUnit(cache);
    }).not.toThrow();
    expect(hit!).toBeUndefined();
    expect(asideFiles()).toHaveLength(1);
    expect(warnings().map((w) => w.filePath)).toContain(dbPath);

    const again = new PlanCache({ dbPath });
    expect(again.lookup(keyInput())?.plan.id).toBe("plan-1");
    again.close();
  });

  it("a file a newer version wrote: runs without it, warns once, leaves the file", () => {
    writeNewerVersion();
    const first = new PlanCache({ dbPath });
    expect(() => useLikeAUnit(first)).not.toThrow();
    // A second unit in the same process.
    const second = new PlanCache({ dbPath });
    expect(second.lookup(keyInput())).toBeUndefined();
    expect(second.size()).toBe(0);
    second.close();

    expect(warnings().filter((w) => w.filePath === dbPath)).toHaveLength(1);
    expect(asideFiles()).toHaveLength(0);
    const after = new Database(dbPath, { readonly: true });
    expect(after.pragma("user_version", { simple: true })).toBe(99);
    after.close();
  });
});

describe("agent memory", () => {
  function useLikeAUnit(memory: AgentMemory): ReturnType<AgentMemory["lookup"]> {
    const facts = memory.lookup({ ...fact, limit: 10, min_confidence: 0.3 });
    memory.record({ ...fact, fact: "The signup button says Register" });
    memory.contradict(1);
    memory.close();
    return facts;
  }

  it("a file that is not a database: moved aside, a new one started", () => {
    writeNotADatabase();
    const memory = new AgentMemory({ dbPath });
    let facts: ReturnType<AgentMemory["lookup"]> | undefined;
    expect(() => {
      facts = useLikeAUnit(memory);
    }).not.toThrow();
    expect(facts).toEqual([]);

    const aside = asideFiles();
    expect(aside).toHaveLength(1);
    expect(warnings()).toContainEqual(expect.objectContaining({ filePath: dbPath, movedTo: path.join(dir, aside[0]!) }));

    const again = new AgentMemory({ dbPath });
    expect(again.size()).toBe(1);
    again.close();
  });

  it("a damaged file: the lookup returns nothing, the file is moved aside and a new one started", () => {
    const seed = new AgentMemory({ dbPath });
    for (let i = 0; i < 300; i++) seed.record({ ...fact, fact: `fact ${i} ${"x".repeat(500)}` });
    seed.close();
    damage();

    const memory = new AgentMemory({ dbPath });
    let facts: ReturnType<AgentMemory["lookup"]> | undefined;
    expect(() => {
      facts = useLikeAUnit(memory);
    }).not.toThrow();
    expect(facts).toEqual([]);
    expect(asideFiles()).toHaveLength(1);
    expect(warnings().map((w) => w.filePath)).toContain(dbPath);

    const again = new AgentMemory({ dbPath });
    expect(again.lookup(fact).map((f) => f.fact)).toEqual(["The signup button says Register"]);
    again.close();
  });

  it("a file a newer version wrote: runs without it, warns once, leaves the file", () => {
    writeNewerVersion();
    expect(useLikeAUnit(new AgentMemory({ dbPath }))).toEqual([]);
    const second = new AgentMemory({ dbPath });
    expect(second.lookup(fact)).toEqual([]);
    second.close();

    expect(warnings().filter((w) => w.filePath === dbPath)).toHaveLength(1);
    expect(asideFiles()).toHaveLength(0);
    const after = new Database(dbPath, { readonly: true });
    expect(after.pragma("user_version", { simple: true })).toBe(99);
    after.close();
  });
});
