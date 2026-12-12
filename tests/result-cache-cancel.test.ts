/**
 * A result computed by a tool call that was cancelled is not cached: the
 * call can stop part-way and still return something that looks complete.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runInCallScope } from "../src/core/call-scope.js";
import { _resetCacheForTests, withResultCache, type ResultCacheMeta } from "../src/core/result-cache.js";

let dir: string;

beforeEach(() => {
  _resetCacheForTests();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "result-cache-cancel-"));
  process.env.AUDIT_RESULT_CACHE_PATH = path.join(dir, "cache.db");
  delete process.env.AUDIT_RESULT_CACHE_TTL_MS;
  delete process.env.AUDIT_RESULT_CACHE_DISABLED;
});

afterEach(() => {
  _resetCacheForTests();
  delete process.env.AUDIT_RESULT_CACHE_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

function cached(compute: () => Promise<unknown>): Promise<{ status: string; cache: ResultCacheMeta }> {
  return withResultCache({
    primitive: "see",
    cacheKeyInputs: { url: "https://example.com/", goal: "g" },
    compute,
  }) as Promise<{ status: string; cache: ResultCacheMeta }>;
}

describe("result cache and cancelled calls", () => {
  it("does not store a result whose call was cancelled while it was computed", async () => {
    const controller = new AbortController();
    const first = await runInCallScope(controller.signal, () =>
      cached(async () => {
        controller.abort();
        return { status: "ok", cost_usd: 0.01 };
      }),
    );
    expect(first.status).toBe("ok");
    expect(first.cache.hit).toBe(false);

    let computed = 0;
    const second = await cached(async () => {
      computed++;
      return { status: "ok", cost_usd: 0.01 };
    });
    expect(computed).toBe(1);
    expect(second.cache.hit).toBe(false);
  });

  it("stores a result whose call was not cancelled", async () => {
    const controller = new AbortController();
    await runInCallScope(controller.signal, () =>
      cached(async () => ({ status: "ok", cost_usd: 0.01 })),
    );
    let computed = 0;
    const second = await cached(async () => {
      computed++;
      return { status: "ok", cost_usd: 0.01 };
    });
    expect(computed).toBe(0);
    expect(second.cache.hit).toBe(true);
  });
});
