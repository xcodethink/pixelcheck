/**
 * Results for local pages are not cached by default, and a cached reply
 * says so first.
 *
 * The result cache key knows only the address and the options. A page on
 * a development server changes between calls, and the same address
 * (`localhost:3000`) serves whichever project is running, so a cached
 * `judge` of `localhost:3000` returned the score of the page as it was
 * before the change, or of another project. Calls for localhost and
 * private network addresses now go to the page every time unless they
 * pass `cache: true`. Public addresses are cached as before.
 *
 * A reply served from the cache used to show `cache.hit: true` as the last
 * field of a long result; it is now the first field.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { _resetCacheForTests, cacheEnabledFor, isLocalPageUrl } from "../src/core/result-cache.js";
import { judge, resolveCriteria } from "../src/core/primitives/judge.js";
import { cacheHitFirst, stampedTextResult } from "../src/mcp/result.js";
import { z } from "zod";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=",
  "base64",
);

describe("which page addresses count as local", () => {
  it.each([
    "http://localhost:3000/",
    "http://app.localhost/",
    "http://127.0.0.1:5173/page",
    "http://[::1]:8080/",
    "http://0.0.0.0:3000/",
    "http://10.0.0.5/",
    "http://172.16.4.2/",
    "http://192.168.1.20:8000/",
    "http://169.254.10.10/",
  ])("%s is local", (url) => {
    expect(isLocalPageUrl(url)).toBe(true);
  });

  it.each(["https://example.com/", "https://8.8.8.8/", "https://localhost.example.com/"])(
    "%s is not local",
    (url) => {
      expect(isLocalPageUrl(url)).toBe(false);
    },
  );

  it("treats a missing or unreadable address as not local", () => {
    expect(isLocalPageUrl(undefined)).toBe(false);
    expect(isLocalPageUrl("not a url")).toBe(false);
  });

  it("caches a local page only when the call asks for it", () => {
    expect(cacheEnabledFor(undefined, "http://localhost:3000/")).toBe(false);
    expect(cacheEnabledFor(true, "http://localhost:3000/")).toBe(true);
    expect(cacheEnabledFor(undefined, "https://example.com/")).toBe(true);
    expect(cacheEnabledFor(false, "https://example.com/")).toBe(false);
  });
});

describe("judge on a local page", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "cache-local-"));
    for (const k of ["AUDIT_RESULT_CACHE_DISABLED", "AUDIT_RESULT_CACHE_PATH"]) saved[k] = process.env[k];
    delete process.env.AUDIT_RESULT_CACHE_DISABLED;
    process.env.AUDIT_RESULT_CACHE_PATH = path.join(dir, "cache.db");
    _resetCacheForTests();
  });

  afterEach(() => {
    _resetCacheForTests();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(url: string, cache?: boolean): { call: () => ReturnType<typeof judge>; calls: () => number } {
    let n = 0;
    const { criteria } = resolveCriteria({ rubrics: ["aesthetic"] });
    const shot = path.join(dir, "shot.png");
    fs.writeFileSync(shot, PNG);
    const opts: Parameters<typeof judge>[0] = {
      url,
      rubrics: ["aesthetic"],
      artifactsRoot: dir,
      ...(cache === undefined ? {} : { cache }),
      _see: (async () => ({
        schema_version: "1.1.0",
        url_input: url,
        url_final: url,
        title: "Page",
        loaded_at: new Date().toISOString(),
        status: "ok" as const,
        dom: null,
        console: null,
        screenshot: { path: shot, sha256: "x", bytes: PNG.length, width: 1, height: 1 },
        note: null,
        persona_id: "judge-default-desktop",
        artifacts_dir: dir,
        cost_usd: 0,
        duration_ms: 1,
      })) as never,
      _callVision: (async () => {
        n++;
        return {
          text: JSON.stringify({
            verdicts: criteria.map((c) => ({ criterion_id: c.id, score: 7, rationale: "ok", evidence: [] })),
            findings: [],
            summary: null,
          }),
          costUsd: 0.01,
          inputTokens: 1,
          outputTokens: 1,
        };
      }) as never,
    };
    return { call: () => judge(opts), calls: () => n };
  }

  it("looks at a localhost page again on every call", async () => {
    const r = run("http://localhost:3000/");
    await r.call();
    const second = await r.call();
    expect(r.calls()).toBe(2);
    expect(second.cache?.hit ?? false).toBe(false);
    expect(second.cost_usd).toBeCloseTo(0.01, 6);
  });

  it("looks at a private network page again on every call", async () => {
    const r = run("http://192.168.1.20:8000/");
    await r.call();
    await r.call();
    expect(r.calls()).toBe(2);
  });

  it("caches a localhost page when the call passes cache: true", async () => {
    const r = run("http://localhost:3000/", true);
    await r.call();
    const second = await r.call();
    expect(r.calls()).toBe(1);
    expect(second.cache?.hit).toBe(true);
  });

  it("still caches a public page by default", async () => {
    const r = run("https://example.com/");
    await r.call();
    const second = await r.call();
    expect(r.calls()).toBe(1);
    expect(second.cache?.hit).toBe(true);
  });
});

describe("a reply served from the cache", () => {
  const base = { status: "ok", url_input: "https://example.com/", title: "Page", cost_usd: 0 };

  it("starts with the cache field", () => {
    const value = { ...base, cache: { hit: true, age_ms: 600_000, key: "k", cost_saved_usd: 0.01 } };
    const text = (stampedTextResult("JudgeResult", z.any(), value).content[0] as { text: string })
      .text;
    expect(text.startsWith('{\n  "cache": {\n    "hit": true,\n    "age_ms": 600000')).toBe(true);
    expect(JSON.parse(text)).toEqual({ ...value, schema_version: expect.any(String) });
  });

  it("keeps the usual order when the result was not served from the cache", () => {
    const value = { ...base, cache: { hit: false, age_ms: 0, key: "k" } };
    expect(Object.keys(cacheHitFirst(value))).toEqual(Object.keys(value));
    expect(Object.keys(cacheHitFirst(base))).toEqual(Object.keys(base));
  });
});
