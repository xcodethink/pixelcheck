/**
 * A result cache file that cannot be used does not fail the call it serves.
 *
 * The cache only saves time and money. When its file is not a database,
 * is damaged, is locked by another process, or was written by a newer
 * version, the call computes as it would without a cache, and a warning
 * names the file. A file that is not a readable database is moved aside
 * (`<file>.corrupt-<time>`) and a new one started. A lock held elsewhere
 * is waited for only briefly, since the wait blocks the whole process.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Database from "better-sqlite3";

import {
  _resetCacheForTests,
  cacheKeyFor,
  lookupCache,
  pruneCache,
  storeCache,
  withResultCache,
} from "../src/core/result-cache.js";
import { getLogger } from "../src/core/logger.js";

let dir: string;
let dbPath: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  _resetCacheForTests();
  delete process.env.AUDIT_RESULT_CACHE_DISABLED;
  delete process.env.AUDIT_RESULT_CACHE_PATH;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "result-cache-broken-"));
  dbPath = path.join(dir, "cache.db");
  process.env.AUDIT_RESULT_CACHE_PATH = dbPath;
  warn = vi.spyOn(getLogger("result-cache"), "warn");
});

afterEach(() => {
  warn.mockRestore();
  _resetCacheForTests();
  delete process.env.AUDIT_RESULT_CACHE_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The file path each warning named. */
function warnedPaths(): unknown[] {
  return warn.mock.calls.map((call: unknown[]) => (call[0] as { filePath?: unknown }).filePath);
}

function judgeOnce(): Promise<{ status: string; score: number; cost_usd: number; cache?: { hit: boolean } }> {
  return withResultCache({
    primitive: "judge",
    cacheKeyInputs: { url: "https://example.com/" },
    compute: async () => ({ status: "ok", score: 7, cost_usd: 0.01 }),
  });
}

describe("a cache file that is not a database", () => {
  it("computes the call, moves the file aside and starts a new one", async () => {
    fs.writeFileSync(dbPath, "This is not a SQLite database. ".repeat(20));
    const first = await judgeOnce();
    expect(first).toMatchObject({ status: "ok", score: 7, cache: { hit: false } });

    const aside = fs.readdirSync(dir).filter((f) => /^cache\.db\.corrupt-/.test(f));
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, aside[0]!), "utf-8")).toContain("This is not a SQLite database.");
    expect(warnedPaths()).toContain(dbPath);
    expect(warn.mock.calls.some((call: unknown[]) => (call[0] as { movedTo?: string }).movedTo === path.join(dir, aside[0]!))).toBe(true);

    // The new file works: the second call is served from it.
    const second = await judgeOnce();
    expect(second.cache?.hit).toBe(true);
  });

  it("moves a damaged file aside when a read finds it damaged", async () => {
    // A real cache with enough rows to span many pages, then its pages
    // past the first overwritten: the file still opens, reads fail.
    const key = cacheKeyFor("judge", { url: "https://example.com/" });
    for (let i = 0; i < 300; i++) {
      storeCache({ key: `${key}-${i}`, primitive: "judge", value: { status: "ok", pad: "x".repeat(500) } });
    }
    storeCache({ key, primitive: "judge", value: { status: "ok", score: 1, cost_usd: 0 } });
    _resetCacheForTests();
    const db = new Database(dbPath);
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.close();
    const fd = fs.openSync(dbPath, "r+");
    const size = fs.fstatSync(fd).size;
    const junk = Buffer.alloc(size - 4096, 0xa5);
    fs.writeSync(fd, junk, 0, junk.length, 4096);
    fs.closeSync(fd);

    const result = await judgeOnce();
    expect(result).toMatchObject({ status: "ok", score: 7, cache: { hit: false } });
    expect(fs.readdirSync(dir).some((f) => /^cache\.db\.corrupt-/.test(f))).toBe(true);
    expect(warnedPaths()).toContain(dbPath);
    expect((await judgeOnce()).cache?.hit).toBe(true);
  });
});

describe("a cache file another process holds", () => {
  it("does not wait seconds for the lock around its first opening", async () => {
    // Another live holder: this process's id with a lock id it does not hold.
    fs.writeFileSync(
      `${dbPath}.init.lock`,
      JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), id: "held-elsewhere" }),
    );
    const started = Date.now();
    const result = await judgeOnce();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toMatchObject({ status: "ok", score: 7 });
    expect(warnedPaths()).toContain(dbPath);
    // Nothing was moved aside: the file is not damaged.
    expect(fs.readdirSync(dir).some((f) => f.includes("corrupt"))).toBe(false);
  });

  it("does not wait seconds for a write another connection holds up", async () => {
    // Open it once so it exists in WAL mode, then hold its write lock.
    expect(lookupCache({ key: "k" }).hit).toBe(false);
    const other = new Database(dbPath);
    other.exec("BEGIN EXCLUSIVE");
    try {
      const started = Date.now();
      storeCache({ key: "k", primitive: "judge", value: { status: "ok" } });
      expect(Date.now() - started).toBeLessThan(2000);
      expect(warnedPaths()).toContain(dbPath);
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
  });
});

describe("a cache file a newer version wrote", () => {
  it("computes the call, names the file and leaves it as it is", async () => {
    const db = new Database(dbPath);
    db.pragma("user_version = 99");
    db.close();
    const result = await judgeOnce();
    expect(result).toMatchObject({ status: "ok", score: 7 });
    expect(warnedPaths()).toContain(dbPath);
    expect(fs.readdirSync(dir).some((f) => f.includes("corrupt"))).toBe(false);
    const after = new Database(dbPath, { readonly: true });
    expect(after.pragma("user_version", { simple: true })).toBe(99);
    after.close();
  });

  it("names the file when a prune asked for directly cannot open it", () => {
    const db = new Database(dbPath);
    db.pragma("user_version = 99");
    db.close();
    expect(() => pruneCache({ dbPath })).toThrow(dbPath);
  });
});
