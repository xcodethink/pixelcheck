/**
 * `see` with `mocks` or `offline` neither answers from the result cache nor
 * leaves its result there: what a simulated page showed is no answer about
 * the real one.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrowserContext, Page } from "playwright";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { checkMocks, setMocks } from "../src/core/mocks.js";
import { see, type OpenFn, type SeeOptions } from "../src/core/primitives/see.js";
import { _resetCacheForTests } from "../src/core/result-cache.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-mocks-see-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  vi.stubEnv("AUDIT_RESULT_CACHE_DISABLED", undefined);
  vi.stubEnv("AUDIT_RESULT_CACHE_PATH", undefined);
  _resetCacheForTests();
});
afterEach(() => {
  _resetCacheForTests();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const context = {
  route: async () => {},
  addInitScript: async () => ({ dispose: async () => {} }),
  pages: () => [],
  on: () => undefined,
} as unknown as BrowserContext;

function opener(opened: Array<Parameters<OpenFn>[0]>, fails = false): OpenFn {
  return async (cfg) => {
    opened.push(cfg);
    const page = {
      url: () => "https://example.test/",
      title: async () => "Stub",
      screenshot: async () => PNG,
      context: () => context,
      evaluate: async () => {
        throw new Error("no page scripting in this stand-in");
      },
    } as unknown as Page;
    if (cfg.mocks) await setMocks(context, cfg.mocks);
    cfg.onPage?.(page);
    if (fails) throw new Error("page.goto: net::ERR_CONNECTION_FAILED at https://example.test/");
    return { page, settled: true, consoleErrors: [], close: async () => {} };
  };
}

const RULES = [{ url: "**/api/orders", status: 500 }];

it("goes to the page every time, before and after a call without them", async () => {
  const opened: Array<Parameters<OpenFn>[0]> = [];
  const call = (more: Partial<SeeOptions>) =>
    see({
      url: "https://example.test/",
      goal: "What is the heading?",
      includeDom: false,
      artifactsRoot: home,
      _open: opener(opened),
      _callVision: async () => ({ text: "Stub.", inputTokens: 1, outputTokens: 1, costUsd: 0 }),
      ...more,
    });
  for (const simulated of [{ mocks: RULES }, { offline: true }]) {
    expect((await call(simulated)).cache).toBeUndefined();
    expect((await call(simulated)).cache).toBeUndefined();
  }
  expect((await call({})).cache?.hit).toBe(false);
  expect((await call({})).cache?.hit).toBe(true);
  expect((await call({ mocks: RULES, cache: true })).cache).toBeUndefined();
  expect(opened).toHaveLength(6);
});

it("passes the rules on as they were checked, and reports them also when the page did not open", async () => {
  const opened: Array<Parameters<OpenFn>[0]> = [];
  const checked = checkMocks(RULES);
  const result = await see({ url: "https://example.test/", mocks: checked, offline: false, includeDom: false, artifactsRoot: home, _open: opener(opened, true) });
  expect(opened[0]).toMatchObject({ offline: false });
  expect(opened[0]!.mocks).toBe(checked);
  expect(result).toMatchObject({ status: "error", mocks: { active: ["**/api/orders → 500"], unused: ["**/api/orders → 500"] } });
});

it("does not open the page, or make a folder, for a rule that is not one", async () => {
  const opened: Array<Parameters<OpenFn>[0]> = [];
  const root = path.join(home, "sees");
  await expect(see({ url: "https://example.test/", mocks: [{ url: "**/a" }], artifactsRoot: root, _open: opener(opened) })).rejects.toThrow(/`mocks\[0\]`/);
  expect(opened).toEqual([]);
  expect(fs.existsSync(root)).toBe(false);
});
