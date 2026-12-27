/** What the result cache keeps when it reaches its size, and which results it can and cannot give back. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _resetCacheForTests, canonicalJsonStringify, isCacheableResult, lookupCache, pruneCache, storeCache, withResultCache } from "../src/core/result-cache.js";

let folder: string;
let dbPath: string;

beforeEach(() => {
  _resetCacheForTests();
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "cache-limits-"));
  dbPath = path.join(folder, "cache.db");
  vi.stubEnv("AUDIT_RESULT_CACHE_PATH", dbPath);
  vi.stubEnv("AUDIT_RESULT_CACHE_TTL_MS", undefined);
  vi.stubEnv("AUDIT_RESULT_CACHE_DISABLED", undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetCacheForTests();
  fs.rmSync(folder, { recursive: true, force: true });
});

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

describe("the size limit of the cache", () => {
  const KEYS = Array.from({ length: 30 }, (_, i) => `k${i}`);
  const kept = (now: number): string[] => KEYS.filter((key) => lookupCache({ key, now, config: { dbPath } }).hit);

  /** 30 results of 100 KB, the first the oldest. */
  const fill = (): void => {
    for (const [i, key] of KEYS.entries()) {
      storeCache({ key, primitive: "judge", value: `${i}`.padEnd(100_000, "x"), now: NOW + i, config: { dbPath } });
    }
  };

  it("drops the results used longest ago until the rest fits", () => {
    fill();
    const { lruEvicted } = pruneCache({ dbPath, now: NOW + 100, maxRows: 0, maxDiskMb: 1 });
    expect(lruEvicted).toBeGreaterThanOrEqual(20);
    expect(lruEvicted).toBeLessThan(30);
    expect(kept(NOW + 200)).toEqual(KEYS.slice(lruEvicted));
  });

  it("keeps what fits when it is looked at again, though the file has not become smaller", () => {
    fill();
    pruneCache({ dbPath, now: NOW + 100, maxRows: 0, maxDiskMb: 1 });
    const before = kept(NOW + 200);
    expect(pruneCache({ dbPath, now: NOW + 300, maxRows: 0, maxDiskMb: 1 }).lruEvicted).toBe(0);
    expect(kept(NOW + 400)).toEqual(before);
  });

  it("ends when nothing is left, though the empty file is over a very small limit", () => {
    storeCache({ key: "one", primitive: "judge", value: 1, now: NOW, config: { dbPath } });
    expect(pruneCache({ dbPath, now: NOW + 1, maxRows: 0, maxDiskMb: 0.001 }).lruEvicted).toBe(1);
    expect(pruneCache({ dbPath, now: NOW + 2, maxRows: 0, maxDiskMb: 0.001 }).lruEvicted).toBe(0);
  });

  it("keeps the usual limit when the variable is not a number", () => {
    fill();
    vi.stubEnv("AUDIT_RESULT_CACHE_MAX_ROWS", "ten");
    vi.stubEnv("AUDIT_RESULT_CACHE_MAX_DISK_MB", "-5");
    expect(pruneCache({ now: NOW + 100 })).toEqual({ removed: 0, lruEvicted: 0 });
  });
});

/** A result as a tool has it: the cache adds how it was found. */
interface Scored {
  cost_usd: number;
  cache?: { hit: boolean; age_ms?: number; cost_saved_usd?: number };
}

describe("the age limit of one call", () => {
  it("computes again when the stored result is older than the call allows, and keeps it for other calls", async () => {
    const ask = (ttlMs?: number) => withResultCache({ primitive: "judge", cacheKeyInputs: { url: "https://shop.example" }, ttlMs, compute: async (): Promise<Scored> => ({ cost_usd: 0.02 }) });
    vi.useFakeTimers({ now: NOW });
    try {
      expect((await ask()).cache?.hit).toBe(false);
      vi.setSystemTime(NOW + HOUR / 2);
      expect((await ask(HOUR / 4)).cache?.hit).toBe(false);
      vi.setSystemTime(NOW + HOUR);
      expect((await ask(HOUR)).cache).toMatchObject({ hit: true, age_ms: HOUR / 2, cost_saved_usd: 0.02 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a result that is no ordinary object", () => {
  it("comes back unchanged, computed or stored", async () => {
    const ask = () => withResultCache({ primitive: "see", cacheKeyInputs: 1, compute: async () => "plain text" });
    expect(await ask()).toBe("plain text");
    expect(lookupCache({ key: await keyOf(), config: { dbPath } })).toMatchObject({ hit: true, value: "plain text" });
    expect(await ask()).toBe("plain text");
  });

  it("is returned but not stored when it cannot be written as JSON", async () => {
    const compute = vi.fn(async () => ({ size: 10n }));
    const ask = () => withResultCache({ primitive: "see", cacheKeyInputs: 2, compute });
    expect(await ask()).toMatchObject({ size: 10n, cache: { hit: false } });
    expect(await ask()).toMatchObject({ size: 10n, cache: { hit: false } });
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("counts as one that worked", () => {
    for (const value of [null, "text", [1], { verdict: "ok" }]) expect(isCacheableResult(value)).toBe(true);
    expect(isCacheableResult({ status: "error" })).toBe(false);
  });

  const keyOf = async (): Promise<string> => (await import("../src/core/result-cache.js")).cacheKeyFor("see", 1);
});

describe("the inputs a cache key is made of", () => {
  it("tells null, a missing value and a missing place in a list apart as JSON does", () => {
    expect(canonicalJsonStringify({ b: null, a: undefined })).toBe('{"b":null}');
    expect(canonicalJsonStringify([undefined, 1, () => 1])).toBe("[null,1,null]");
    expect(canonicalJsonStringify(undefined)).toBe("null");
  });
});
