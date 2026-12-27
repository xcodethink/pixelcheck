/**
 * The default page wait: `load`, then a bounded settle step.
 *
 * - Only a call without `wait_for` asks the opener to settle; an explicit
 *   value (`load`, `domcontentloaded`, `networkidle`, a selector) is kept as
 *   is.
 * - `may_still_be_loading: true` appears exactly when the settle step ran
 *   out of time; otherwise the field is absent.
 * - The default and an explicit `load` never share a cached result.
 * - `settleAfterLoad` stays within its budget and does not flag a page
 *   whose only activity is network traffic.
 *
 * Real-browser behaviour (a page that keeps polling, a page that renders
 * late, a page that never stops loading) is in
 * tests/integration/default-wait.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";

import { see, type OpenFn } from "../src/core/primitives/see.js";
import { act, type PlaywrightOpenFn } from "../src/core/primitives/act.js";
import { extract, type StagehandOpenFn } from "../src/core/primitives/extract.js";
import { diagnose } from "../src/core/primitives/diagnose.js";
import { judge } from "../src/core/primitives/judge.js";
import { DARK_PATTERN_CRITERIA } from "../src/core/critics/dark-pattern.js";
import { settleAfterLoad, SETTLE_BUDGET_MS } from "../src/core/page-settle.js";
import { _resetCacheForTests } from "../src/core/result-cache.js";
import type { WaitFor } from "../src/core/primitives/see.js";

function tinyPng(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
}

/** A page with no scripting: enough for a capture, nothing else. */
function stubPage(): Page {
  return {
    url: () => "https://example.test/",
    title: async () => "Stub",
    screenshot: async () => tinyPng(),
    waitForTimeout: async () => {},
    evaluate: async () => {
      throw new Error("no page scripting in this stub");
    },
  } as unknown as Page;
}

interface Seen {
  waitFor?: WaitFor;
  settle?: boolean;
}

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "default-wait-"));
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

function seeOpener(settled: boolean | undefined, seen: Seen[]): OpenFn {
  return async (cfg) => {
    seen.push({ waitFor: cfg.waitFor, settle: cfg.settle });
    return {
      page: stubPage(),
      ...(settled === undefined ? {} : { settled }),
      consoleErrors: [],
      close: async () => {},
    };
  };
}

function actOpener(settled: boolean | undefined, seen: Seen[]): PlaywrightOpenFn {
  return async (cfg) => {
    seen.push({ waitFor: cfg.waitFor, settle: cfg.settle });
    return {
      page: stubPage(),
      context: null,
      ...(settled === undefined ? {} : { settled }),
      consoleErrors: [],
      close: async () => {},
    };
  };
}

function extractOpener(settled: boolean | undefined, seen: Seen[]): StagehandOpenFn {
  return async (cfg) => {
    seen.push({ waitFor: cfg.waitFor, settle: cfg.settle });
    return {
      page: stubPage(),
      context: null,
      ...(settled === undefined ? {} : { settled }),
      consoleErrors: [],
      extract: async () => ({ ok: true }),
      readMetrics: async () => ({ extractPromptTokens: 0, extractCompletionTokens: 0 }),
      close: async () => {},
    };
  };
}

const runSee = (waitFor: WaitFor | undefined, settled: boolean | undefined, seen: Seen[]) =>
  see({
    url: "https://example.test/",
    ...(waitFor === undefined ? {} : { waitFor }),
    includeDom: false,
    artifactsRoot: workspace,
    _open: seeOpener(settled, seen),
  });

const runAct = (waitFor: WaitFor | undefined, settled: boolean | undefined, seen: Seen[]) =>
  act({
    url: "https://example.test/",
    steps: [{ type: "wait", ms: 0 }],
    ...(waitFor === undefined ? {} : { waitFor }),
    includeDom: false,
    artifactsRoot: workspace,
    _open: actOpener(settled, seen),
  });

const runExtract = (waitFor: WaitFor | undefined, settled: boolean | undefined, seen: Seen[]) =>
  extract({
    url: "https://example.test/",
    schema: { type: "object", properties: { ok: { type: "boolean" } } },
    ...(waitFor === undefined ? {} : { waitFor }),
    artifactsRoot: workspace,
    cache: false,
    _openStagehand: extractOpener(settled, seen),
  });

const PRIMITIVES = [
  ["see", runSee],
  ["act", runAct],
  ["extract", runExtract],
] as const;

const EXPLICIT: WaitFor[] = ["load", "domcontentloaded", "networkidle", { type: "selector", selector: "#app" }];

describe.each(PRIMITIVES)("%s: which calls settle", (_name, run) => {
  it("without wait_for: navigates to load, then asks to settle", async () => {
    const seen: Seen[] = [];
    await run(undefined, undefined, seen);
    expect(seen).toEqual([{ waitFor: "load", settle: true }]);
  });

  it.each(EXPLICIT.map((w) => [JSON.stringify(w), w] as const))(
    "with wait_for %s: uses it as is, no settle step",
    async (_label, waitFor) => {
      const seen: Seen[] = [];
      await run(waitFor, undefined, seen);
      expect(seen).toEqual([{ waitFor, settle: false }]);
    },
  );
});

describe.each(PRIMITIVES)("%s: may_still_be_loading", (_name, run) => {
  it("is true when the settle step ran out of time", async () => {
    const r = await run(undefined, false, []);
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(true);
  });

  it("is absent when the page settled", async () => {
    const r = await run(undefined, true, []);
    expect(r.status).toBe("ok");
    expect("may_still_be_loading" in r).toBe(false);
  });

  it("is absent when no settle step ran (explicit wait_for)", async () => {
    const r = await run("load", undefined, []);
    expect("may_still_be_loading" in r).toBe(false);
  });
});

describe("diagnose: passes may_still_be_loading through from its capture", () => {
  it.each([
    [true, true],
    [false, false],
  ] as const)("capture flag %s -> result flag present: %s", async (flag, present) => {
    const shot = path.join(workspace, "shot.png");
    fs.writeFileSync(shot, tinyPng());
    const r = await diagnose({
      url: "https://example.test/",
      artifactsRoot: workspace,
      cache: false,
      _see: async (opts) => ({
        ...(await runSee(opts.waitFor, undefined, [])),
        screenshot: { path: shot, sha256: "0".repeat(64), width: 1, height: 1 },
        ...(flag ? { may_still_be_loading: true } : {}),
      }),
      _callVision: async () => ({
        text: JSON.stringify({ executive_summary: "Nothing stands out.", findings: [] }),
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0,
      }),
    });
    expect(r.may_still_be_loading === true).toBe(present);
  });
});

describe("cache: the default wait is not the same call as any explicit value", () => {
  const keys = ["PIXELCHECK_HOME", "AUDIT_RESULT_CACHE_DISABLED", "AUDIT_RESULT_CACHE_PATH"];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    _resetCacheForTests();
    process.env.PIXELCHECK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "default-wait-cache-"));
    delete process.env.AUDIT_RESULT_CACHE_DISABLED;
    delete process.env.AUDIT_RESULT_CACHE_PATH;
  });
  afterEach(() => {
    _resetCacheForTests();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("a second default call is served from the cache; an explicit networkidle or load is not", async () => {
    const seen: Seen[] = [];
    const call = (waitFor: WaitFor | undefined) =>
      see({
        url: "https://example.test/",
        goal: "What is the heading?",
        ...(waitFor === undefined ? {} : { waitFor }),
        includeDom: false,
        artifactsRoot: workspace,
        _open: seeOpener(true, seen),
        _callVision: async () => ({ text: "Stub.", inputTokens: 1, outputTokens: 1, costUsd: 0 }),
      });
    expect((await call(undefined)).cache?.hit).toBe(false);
    expect((await call(undefined)).cache?.hit).toBe(true);
    // The old default: a result cached under it must not answer the new one.
    expect((await call("networkidle")).cache?.hit).toBe(false);
    expect((await call("load")).cache?.hit).toBe(false);
    expect(seen.map((s) => s.settle)).toEqual([true, false, false]);
  });

  it("judge: the same holds for its cache", async () => {
    const waits: Array<WaitFor | undefined> = [];
    const call = (waitFor: WaitFor | undefined) =>
      judge({
        url: "https://example.test/",
        rubrics: ["dark_pattern"],
        ...(waitFor === undefined ? {} : { waitFor }),
        artifactsRoot: workspace,
        _see: async (opts) => {
          waits.push(opts.waitFor);
          return runSee(opts.waitFor, true, []);
        },
        _callVision: async () => ({
          text: JSON.stringify({
            verdicts: DARK_PATTERN_CRITERIA.map((c) => ({ criterion_id: c.id, score: 8, rationale: "", evidence: [] })),
            findings: [],
            summary: null,
          }),
          inputTokens: 1,
          outputTokens: 1,
          costUsd: 0,
        }),
      });
    expect((await call(undefined)).cache?.hit).toBe(false);
    expect((await call(undefined)).cache?.hit).toBe(true);
    expect((await call("load")).cache?.hit).toBe(false);
    // judge hands the caller's value to see; see applies the default.
    expect(waits).toEqual([undefined, "load"]);
  });
});

describe("settleAfterLoad", () => {
  /** A page whose stability phases answer as given, in waitForPageStable's order. */
  function phasedPage(answers: { networkIdle: boolean; domStable: boolean; contentReady: boolean }) {
    const waitForLoadState = vi.fn(async () => {
      if (!answers.networkIdle) throw new Error("page.waitForLoadState: Timeout exceeded");
    });
    const evaluate = vi
      .fn()
      .mockResolvedValueOnce(answers.domStable) // DOM mutations
      .mockResolvedValueOnce(true) // hydration
      .mockResolvedValueOnce(answers.contentReady); // loading indicators
    return { page: { waitForLoadState, evaluate } as unknown as Page, waitForLoadState, evaluate };
  }

  it("splits its budget so the three timed phases add up to it", async () => {
    // The budget is what is left until a deadline: on a slow machine a
    // millisecond passes before the split.
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const { page, waitForLoadState, evaluate } = phasedPage({ networkIdle: true, domStable: true, contentReady: true });
    await settleAfterLoad(page).finally(() => clock.mockRestore());
    const third = SETTLE_BUDGET_MS / 3;
    expect(waitForLoadState).toHaveBeenCalledWith("networkidle", { timeout: third });
    expect(evaluate.mock.calls[0]![1]).toBe(third); // DOM phase
    expect(evaluate.mock.calls[2]![1]).toBe(third); // loading-indicator phase
    expect(SETTLE_BUDGET_MS).toBe(3000);
  });

  it.each([
    ["everything settled", { networkIdle: true, domStable: true, contentReady: true }, true],
    ["only the network is still busy", { networkIdle: false, domStable: true, contentReady: true }, true],
    ["the DOM is still changing", { networkIdle: true, domStable: false, contentReady: true }, false],
    ["a loading indicator is still showing", { networkIdle: true, domStable: true, contentReady: false }, false],
  ] as const)("%s -> settled %s", async (_label, answers, expected) => {
    expect(await settleAfterLoad(phasedPage(answers).page)).toBe(expected);
  });
});
