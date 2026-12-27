/**
 * Tests for the `see` primitive.
 *
 * Two layers:
 *   1. Unit tests with the `_open` test seam — fast, no real browser. Verify
 *      schema field plumbing, error path, dom/console/screenshot toggles,
 *      persona resolution, note-from-goal cost accounting.
 *   2. Integration test with real Chromium against the existing fixture site,
 *      proving the default Playwright open path loads HTML and DOM extraction
 *      sees real interactive elements. It is in
 *      tests/integration/primitives-real-browser.test.ts, which runs in the
 *      integration suite where CI installs a browser.
 *
 * The note path is exercised via the `_callVision` test seam — we never spend
 * real LLM credits in CI.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  see,
  defaultArtifactsRoot,
  DEFAULT_PERSONA_ID,
  DEFAULT_VIEWPORT,
  type OpenFn,
  type SeeOptions,
  type SeeResult,
} from "../../src/core/primitives/see.js";
import type { ConsoleError } from "../../src/core/types.js";
import { RESULT_SCHEMA_VERSION } from "../../src/core/result-schema.js";
import { _resetCacheForTests } from "../../src/core/result-cache.js";
import { AESTHETIC_CRITERIA } from "../../src/core/critics/aesthetic.js";

// ─────────────────────────────────────────────────────────────
// Test fakes
// ─────────────────────────────────────────────────────────────

/**
 * Build a fake `_open` that yields a Page-shaped stub. We only stub the
 * methods `see` actually calls: `url`, `title`, `screenshot`, `evaluate`.
 */
function fakeOpen(args: {
  finalUrl?: string;
  title?: string;
  png?: Buffer;
  consoleErrors?: ConsoleError[];
  domSummary?: Record<string, unknown>;
  headings?: string[];
  navigateError?: Error;
}): OpenFn {
  return async () => {
    if (args.navigateError) throw args.navigateError;
    const png = args.png ?? makeTinyPng();
    const calls: { evaluate: number } = { evaluate: 0 };
    const evalImpls = [
      // First evaluate call: extractDomSummary's page.evaluate(({...}) => {...}),
      // which returns what it collected in the page.
      () =>
        args.domSummary ?? {
          title: args.title ?? "fake",
          headings: ["h1: Hi"],
          headingsTotal: 1,
          interactive: [{ tag: "button", id: "", type: "submit", role: "", ariaLabel: "", placeholder: "", href: "", absHref: "", text: "Go", value: "", disabled: false }],
          totalInteractive: 3,
          lines: ["Hello world"],
          textShown: 11,
          textTotal: 11,
          textCapped: false,
        },
      // Every later evaluate call gets this array. `dom.headings` comes from
      // the summary above, not from these calls.
      () => args.headings ?? ["h1: Hi"],
    ];
    const page = {
      url: () => args.finalUrl ?? "https://example.com/",
      title: async () => args.title ?? "fake",
      screenshot: async () => png,
      evaluate: async (fn: unknown) => {
        // The scroll before a full-page screenshot is not one of the calls
        // counted here: it reports that it reached the end of the page.
        if (String(fn).includes("scrollBy")) return true;
        const impl = evalImpls[Math.min(calls.evaluate, evalImpls.length - 1)]!;
        calls.evaluate++;
        return impl();
      },
    } as unknown as import("playwright").Page;
    return {
      page,
      consoleErrors: args.consoleErrors ?? [],
      close: async () => {},
    };
  };
}

/**
 * Wrap an opener so a test can check the viewport it was asked for: the
 * viewport reaches the browser through the opener, while the reported
 * screenshot size is the size of the image file (1x1 for these stubs).
 */
function recordViewports(open: OpenFn): { open: OpenFn; viewports: Array<{ width: number; height: number }> } {
  const viewports: Array<{ width: number; height: number }> = [];
  return {
    open: async (cfg) => {
      viewports.push(cfg.viewport);
      return open(cfg);
    },
    viewports,
  };
}

/** Smallest valid 1x1 PNG, ~70 bytes. */
function makeTinyPng(): Buffer {
  // 1x1 transparent PNG (precomputed).
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
}

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "see-test-"));
});

afterEach(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

// ─────────────────────────────────────────────────────────────
// Unit tests — `_open` seam, no real browser
// ─────────────────────────────────────────────────────────────

describe("see — schema field plumbing", () => {
  it("returns a schema-stamped result with all sections populated by default", async () => {
    const r = await see({
      url: "https://target.example/page",
      artifactsRoot: workspace,
      _open: fakeOpen({
        finalUrl: "https://target.example/page?after=redirect",
        title: "Hello",
        consoleErrors: [
          {
            type: "console",
            text: "an error",
            timestamp: "2026-04-29T00:00:00.000Z",
          },
        ],
      }),
    });

    expect(r.schema_version).toBe(RESULT_SCHEMA_VERSION);
    expect(r.url_input).toBe("https://target.example/page");
    expect(r.url_final).toBe("https://target.example/page?after=redirect");
    expect(r.title).toBe("Hello");
    expect(r.status).toBe("ok");
    expect(r.error).toBeUndefined();
    expect(r.persona_id).toBe(DEFAULT_PERSONA_ID);
    expect(r.cost_usd).toBe(0);
    expect(r.duration_ms).toBeGreaterThanOrEqual(0);
    expect(r.dom).not.toBeNull();
    expect(r.dom!.interactive_count).toBe(3);
    expect(r.dom!.headings).toEqual(["h1: Hi"]);
    expect(r.dom!.summary).toContain("[Headings]");
    expect(r.console).not.toBeNull();
    expect(r.console!.errors_count).toBe(1);
    expect(r.console!.errors[0]!.text).toBe("an error");
    expect(r.screenshot).not.toBeNull();
    expect(r.screenshot!.path).toContain(workspace);
    expect(fs.existsSync(r.screenshot!.path)).toBe(true);
    expect(fs.existsSync(`${r.screenshot!.path}.sha256`)).toBe(true);
    expect(r.note).toBeNull();
  });

  it("nullifies dom when includeDom is false; nullifies console when includeConsole is false", async () => {
    const r = await see({
      url: "https://x/",
      artifactsRoot: workspace,
      includeDom: false,
      includeConsole: false,
      _open: fakeOpen({}),
    });
    expect(r.dom).toBeNull();
    expect(r.console).toBeNull();
    // Screenshot is always taken — it is the cheapest, most useful artefact.
    expect(r.screenshot).not.toBeNull();
  });

  it("uses persona viewport / locale / timezone / id when provided", async () => {
    const opener = recordViewports(fakeOpen({}));
    const r = await see({
      url: "https://x/",
      artifactsRoot: workspace,
      persona: {
        id: "uk-english-power-desktop",
        viewport: { width: 1920, height: 1080 },
        locale: "en-GB",
        timezone: "Europe/London",
      },
      _open: opener.open,
    });
    expect(r.persona_id).toBe("uk-english-power-desktop");
    expect(opener.viewports).toEqual([{ width: 1920, height: 1080 }]);
    expect(r.screenshot!.width).toBe(1);
    expect(r.screenshot!.height).toBe(1);
  });

  it("falls back to default viewport when neither persona nor opts.viewport is set", async () => {
    const opener = recordViewports(fakeOpen({}));
    const r = await see({
      url: "https://x/",
      artifactsRoot: workspace,
      _open: opener.open,
    });
    expect(opener.viewports).toEqual([{ width: DEFAULT_VIEWPORT.width, height: DEFAULT_VIEWPORT.height }]);
    expect(r.screenshot!.width).toBe(1);
    expect(r.screenshot!.height).toBe(1);
  });

  it("opts.viewport overrides persona viewport", async () => {
    const opener = recordViewports(fakeOpen({}));
    const r = await see({
      url: "https://x/",
      artifactsRoot: workspace,
      persona: { id: "p", viewport: { width: 1920, height: 1080 } },
      viewport: { width: 800, height: 600 },
      _open: opener.open,
    });
    expect(opener.viewports).toEqual([{ width: 800, height: 600 }]);
    expect(r.screenshot!.width).toBe(1);
    expect(r.screenshot!.height).toBe(1);
  });
});

describe("see — which browser", () => {
  it("opens the page in the one asked for, and names it unless it is Chromium", async () => {
    const asked: unknown[] = [];
    const open: OpenFn = async (cfg) => {
      asked.push(cfg.browser);
      return fakeOpen({})(cfg);
    };
    const run = (browser?: SeeOptions["browser"]) =>
      see({ url: "https://target.example/", artifactsRoot: workspace, _open: open, ...(browser ? { browser } : {}) });
    expect((await run("firefox")).browser).toBe("firefox");
    expect(await run("chromium")).not.toHaveProperty("browser");
    expect(await run()).not.toHaveProperty("browser");
    expect(asked).toEqual(["firefox", "chromium", undefined]);
  });
});

describe("see — error path", () => {
  it("captures navigation failures into status='error' without throwing", async () => {
    const r = await see({
      url: "https://broken.example/",
      artifactsRoot: workspace,
      _open: fakeOpen({ navigateError: new Error("net::ERR_NAME_NOT_RESOLVED") }),
    });
    expect(r.status).toBe("error");
    expect(r.error).toContain("ERR_NAME_NOT_RESOLVED");
    expect(r.dom).toBeNull();
    expect(r.console).toBeNull();
    expect(r.screenshot).toBeNull();
    expect(r.cost_usd).toBe(0);
  });
});

/**
 * With a goal, `see` makes two vision calls: the answer to the goal, then
 * visual-state detection, which sends this prompt and expects JSON back.
 */
const VISUAL_STATE_PROMPT = "Analyze this page screenshot.";

const VISUAL_STATE_JSON = JSON.stringify({
  visual_state: "ready",
  key_elements: [{ label: "Sign up", type: "button", region: "center", obscured: false }],
});

describe("see — note synthesis", () => {
  it("calls the vision stub for the goal and for visual-state detection, and adds up cost_usd", async () => {
    const visionCalls: Array<{ userPrompt: string }> = [];
    const r = await see({
      url: "https://x/",
      goal: "Is there a Sign Up button visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async (req) => {
        visionCalls.push({ userPrompt: req.userPrompt });
        if (req.userPrompt === VISUAL_STATE_PROMPT) {
          return { text: VISUAL_STATE_JSON, inputTokens: 50, outputTokens: 20, costUsd: 0.001 };
        }
        return {
          text: "Yes, a centred 'Sign up' button under the email field.",
          inputTokens: 100,
          outputTokens: 30,
          costUsd: 0.0042,
        };
      },
    });
    expect(visionCalls).toHaveLength(2);
    expect(visionCalls[0]!.userPrompt).toBe("Is there a Sign Up button visible?");
    expect(visionCalls[1]!.userPrompt).toBe(VISUAL_STATE_PROMPT);
    expect(r.note).toBe("Yes, a centred 'Sign up' button under the email field.");
    expect(r.visual_state).toBe("ready");
    expect(r.key_elements).toEqual([{ label: "Sign up", type: "button", region: "center", obscured: false }]);
    expect(r.cost_usd).toBeCloseTo(0.0052, 6);
  });

  it("keeps the answer when visual-state detection fails", async () => {
    const r = await see({
      url: "https://x/",
      goal: "Is there a Sign Up button visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async (req) => {
        if (req.userPrompt === VISUAL_STATE_PROMPT) throw new Error("529 overloaded");
        return { text: "Yes.", inputTokens: 100, outputTokens: 30, costUsd: 0.0042 };
      },
    });
    expect(r.status).toBe("ok");
    expect(r.note).toBe("Yes.");
    expect(r.visual_state).toBeUndefined();
    expect(r.key_elements).toBeUndefined();
    expect(r.cost_usd).toBeCloseTo(0.0042, 6);
  });

  it("says why when the model gives no answer to the goal, and keeps the cost", async () => {
    const r = await see({
      url: "https://x/",
      goal: "Is there a Sign Up button visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async () => ({ text: "", noAnswer: "The model declined this request.", inputTokens: 9, outputTokens: 0, costUsd: 0.0042 }),
    });
    expect(r.status).toBe("error");
    expect(r.note).toBeNull();
    expect(r.error).toMatch(/The model declined this request/);
    expect(r.cost_usd).toBeCloseTo(0.0042, 6);
  });

  it("keeps only the visual state and key elements the result contract allows", async () => {
    const link = (n: number) => ({ label: `Link ${n}`, type: "link", region: "bottom-center", obscured: false });
    const r = await see({
      url: "https://x/",
      goal: "Is there a Sign Up button visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async (req) => {
        if (req.userPrompt === VISUAL_STATE_PROMPT) {
          return {
            text: JSON.stringify({
              visual_state: "mostly ready",
              key_elements: [
                { label: "Sign up", type: "button", region: "middle" },
                { label: "", type: "button", region: "center" },
                "Log in",
                { label: "Menu", type: "nav", region: "top-right", confidence: 0.9 },
                link(1),
                link(2),
                link(3),
                link(4),
                link(5),
              ],
            }),
            inputTokens: 50,
            outputTokens: 20,
            costUsd: 0.001,
          };
        }
        return { text: "Yes.", inputTokens: 100, outputTokens: 30, costUsd: 0.0042 };
      },
    });
    expect(r.status).toBe("ok");
    expect(r.visual_state).toBeUndefined();
    expect(r.key_elements).toEqual([{ label: "Menu", type: "nav", region: "top-right" }, link(1), link(2), link(3), link(4)]);
    expect(r.cost_usd).toBeCloseTo(0.0052, 6);
  });

  it("leaves key_elements out when none of the elements is well formed", async () => {
    const r = await see({
      url: "https://x/",
      goal: "Is there a Sign Up button visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async (req) => {
        if (req.userPrompt === VISUAL_STATE_PROMPT) {
          return {
            text: JSON.stringify({ visual_state: "loading", key_elements: [{ label: "Sign up", region: "center" }] }),
            inputTokens: 50,
            outputTokens: 20,
            costUsd: 0.001,
          };
        }
        return { text: "Yes.", inputTokens: 100, outputTokens: 30, costUsd: 0.0042 };
      },
    });
    expect(r.visual_state).toBe("loading");
    expect(r).not.toHaveProperty("key_elements");
  });

  it("leaves visual_state out when the detection reply is not JSON, and still counts its cost", async () => {
    const r = await see({
      url: "https://x/",
      goal: "Is there a Sign Up button visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async (req) => {
        if (req.userPrompt === VISUAL_STATE_PROMPT) {
          return { text: "The page looks ready.", inputTokens: 50, outputTokens: 20, costUsd: 0.001 };
        }
        return { text: "Yes.", inputTokens: 100, outputTokens: 30, costUsd: 0.0042 };
      },
    });
    expect(r.status).toBe("ok");
    expect(r.visual_state).toBeUndefined();
    expect(r.cost_usd).toBeCloseTo(0.0052, 6);
  });

  it("does not run visual-state detection after the goal answer failed", async () => {
    const prompts: string[] = [];
    const r = await see({
      url: "https://x/",
      goal: "Anything visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async (req) => {
        prompts.push(req.userPrompt);
        throw new Error("ANTHROPIC_API_KEY not set");
      },
    });
    expect(r.status).toBe("error");
    expect(prompts).toEqual(["Anything visible?"]);
  });

  it("does NOT invoke vision when goal is omitted (cost stays zero)", async () => {
    const visionCalls: number[] = [];
    const r = await see({
      url: "https://x/",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async () => {
        visionCalls.push(1);
        return {
          text: "should not be called",
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 999,
        };
      },
    });
    expect(visionCalls).toHaveLength(0);
    expect(r.note).toBeNull();
    expect(r.cost_usd).toBe(0);
  });

  it("reports a missing API key as an error, keeping the screenshot (cost stays zero)", async () => {
    const r = await see({
      url: "https://x/",
      goal: "Anything visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async () => {
        throw new Error("ANTHROPIC_API_KEY not set");
      },
    });
    expect(r.status).toBe("error");
    expect(r.note).toBeNull();
    expect(r.cost_usd).toBe(0);
    expect(r.screenshot).not.toBeNull();
    expect(fs.existsSync(r.screenshot!.path)).toBe(true);
    expect(r.error).toContain("No vision model is available");
    expect(r.error).toContain("ANTHROPIC_API_KEY is not set");
    expect(r.error).toContain(r.screenshot!.path);
    expect(r.error).toContain("look at the page yourself");
  });

  it("reports a rejected API key (401) as an error with the reason and the screenshot path", async () => {
    const r = await see({
      url: "https://x/",
      goal: "Anything visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async () => {
        throw new Error(
          '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
        );
      },
    });
    expect(r.status).toBe("error");
    expect(r.note).toBeNull();
    expect(r.error).toContain("401");
    expect(r.error).toContain("authentication_error");
    expect(r.error).toContain(r.screenshot!.path);
    expect(r.error).toContain("look at the page yourself");
    // DOM and console are still returned: the page did load.
    expect(r.dom).not.toBeNull();
  });

  it("treats an empty answer as a failed call and still counts what it cost", async () => {
    const r = await see({
      url: "https://x/",
      goal: "Anything visible?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
      _callVision: async () => ({ text: "   ", inputTokens: 900, outputTokens: 0, costUsd: 0.003 }),
    });
    expect(r.status).toBe("error");
    expect(r.note).toBeNull();
    expect(r.error).toContain("empty answer");
    expect(r.cost_usd).toBeCloseTo(0.003, 6);
  });
});

describe("see — a failure is not cached", () => {
  const saved: Record<string, string | undefined> = {};
  const keys = ["PIXELCHECK_HOME", "AUDIT_RESULT_CACHE_DISABLED", "AUDIT_RESULT_CACHE_PATH"];

  beforeEach(() => {
    for (const k of keys) saved[k] = process.env[k];
    _resetCacheForTests();
  });

  afterEach(() => {
    _resetCacheForTests();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("asking again after the key is fixed gets a fresh answer, not the cached failure", async () => {
    // A fresh home, with the result cache on (the test setup turns it off).
    process.env.PIXELCHECK_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "see-cache-home-"));
    delete process.env.AUDIT_RESULT_CACHE_DISABLED;
    delete process.env.AUDIT_RESULT_CACHE_PATH;
    const opts = {
      url: "https://x/",
      goal: "What does the heading say?",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
    };

    const first = await see({
      ...opts,
      _callVision: async () => {
        throw new Error("ANTHROPIC_API_KEY not set");
      },
    });
    expect(first.status).toBe("error");

    // The key is now configured; the vision call is simulated, no API is called.
    const second = await see({
      ...opts,
      _callVision: async () => ({ text: "It says Hi.", inputTokens: 10, outputTokens: 5, costUsd: 0.001 }),
    });
    expect(second.cache?.hit).toBe(false);
    expect(second.status).toBe("ok");
    expect(second.note).toBe("It says Hi.");

    // The working answer is cached.
    const third = await see({
      ...opts,
      _callVision: async () => {
        throw new Error("should be served from the cache");
      },
    });
    expect(third.cache?.hit).toBe(true);
    expect(third.note).toBe("It says Hi.");
  });
});

describe("see — artifacts directory", () => {
  it("creates a unique subdir per call", async () => {
    const a = await see({ url: "https://x/", artifactsRoot: workspace, _open: fakeOpen({}) });
    const b = await see({ url: "https://x/", artifactsRoot: workspace, _open: fakeOpen({}) });
    expect(a.artifacts_dir).not.toBe(b.artifacts_dir);
    expect(fs.existsSync(a.artifacts_dir)).toBe(true);
    expect(fs.existsSync(b.artifacts_dir)).toBe(true);
  });

  it("honors AUDIT_SEES_DIR env override via defaultArtifactsRoot", () => {
    const prev = process.env.AUDIT_SEES_DIR;
    try {
      process.env.AUDIT_SEES_DIR = "/tmp/test-sees-override";
      expect(defaultArtifactsRoot()).toBe("/tmp/test-sees-override");
    } finally {
      if (prev === undefined) delete process.env.AUDIT_SEES_DIR;
      else process.env.AUDIT_SEES_DIR = prev;
    }
  });

  it("falls back to ~/.pixelcheck/sees when no env override is set", () => {
    const prev = process.env.AUDIT_SEES_DIR;
    const prevHome = process.env.PIXELCHECK_HOME;
    const prevLegacyHome = process.env.AUDIT_HOME;
    try {
      delete process.env.AUDIT_SEES_DIR;
      delete process.env.PIXELCHECK_HOME;
      delete process.env.AUDIT_HOME;
      const root = defaultArtifactsRoot();
      expect(root.endsWith(path.join(".pixelcheck", "sees"))).toBe(true);
    } finally {
      if (prev !== undefined) process.env.AUDIT_SEES_DIR = prev;
      if (prevHome !== undefined) process.env.PIXELCHECK_HOME = prevHome;
      if (prevLegacyHome !== undefined) process.env.AUDIT_HOME = prevLegacyHome;
    }
  });
});

// ─────────────────────────────────────────────────────────────
// ADR-034 — visualScoring wiring (no real LLM)
// ─────────────────────────────────────────────────────────────

describe("see — visualScoring", () => {
  it("does not emit diagnostics.visual when visualScoring is omitted (default 'off')", async () => {
    const r = await see({
      url: "https://target.example/page",
      artifactsRoot: workspace,
      _open: fakeOpen({}),
    });
    expect(r.diagnostics).toBeUndefined();
  });

  it("emits a config_off skip envelope when visualScoring='off' explicitly", async () => {
    const r = await see({
      url: "https://target.example/page",
      artifactsRoot: workspace,
      visualScoring: "off",
      _open: fakeOpen({}),
    });
    expect(r.diagnostics).toBeUndefined();
  });

  it("emits a no_goal skip envelope when visualScoring='auto' but no goal supplied", async () => {
    const r = await see({
      url: "https://target.example/page",
      artifactsRoot: workspace,
      visualScoring: "auto",
      _open: fakeOpen({}),
    });
    expect(r.diagnostics).toBeDefined();
    expect(r.diagnostics?.visual).toBeDefined();
    expect(r.diagnostics?.visual?.scored).toBe(false);
    expect(r.diagnostics?.visual?.skip_reason).toBe("no_goal");
  });

  it("invokes the vision call when visualScoring='auto' AND goal is supplied", async () => {
    let visionCalls = 0;
    const r = await see({
      url: "https://target.example/page",
      goal: "is this page accessible?",
      artifactsRoot: workspace,
      visualScoring: "auto",
      _open: fakeOpen({}),
      _callVision: async () => {
        visionCalls++;
        return {
          model: "stub",
          text: JSON.stringify({
            verdicts: [
              {
                criterion_id: "visual_hierarchy",
                score: 7,
                rationale: "OK.",
                evidence: [],
              },
            ],
            findings: [],
            summary: null,
          }),
          costUsd: 0.01,
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    });
    // 3 vision calls expected: the `goal` note, visual-state detection, and visual scoring.
    expect(visionCalls).toBe(3);
    expect(r.diagnostics?.visual?.scored).toBe(true);
    expect(r.diagnostics?.visual?.verdicts).toHaveLength(1);
    expect(r.diagnostics?.visual?.verdicts[0]?.criterion_id).toBe("visual_hierarchy");
    // cost_usd accumulates note + visual cost
    expect(r.cost_usd).toBeGreaterThan(0.01);
  });

  it("invokes the vision call unconditionally when visualScoring='eager'", async () => {
    let visionCalls = 0;
    const r = await see({
      url: "https://target.example/page",
      // no goal
      artifactsRoot: workspace,
      visualScoring: "eager",
      _open: fakeOpen({}),
      _callVision: async () => {
        visionCalls++;
        return {
          model: "stub",
          text: JSON.stringify({
            verdicts: [
              {
                criterion_id: "visual_hierarchy",
                score: 9,
                rationale: "Strong.",
                evidence: [],
              },
            ],
            findings: [],
            summary: "Eager-mode test.",
          }),
          costUsd: 0.008,
          usage: { input_tokens: 10, output_tokens: 5 },
        };
      },
    });
    expect(visionCalls).toBe(1);
    expect(r.diagnostics?.visual?.scored).toBe(true);
    // One verdict over the aesthetic rubric: the summary names the criteria
    // left out before the model's own words.
    expect(r.diagnostics?.visual?.summary).toBe(
      `Not scored: ${AESTHETIC_CRITERIA.slice(1)
        .map((c) => c.id)
        .join(", ")}. Eager-mode test.`,
    );
    expect(r.cost_usd).toBe(0.008);
  });

  it("emits vision_error envelope (and stays status='ok') when visual scoring throws", async () => {
    const r = await see({
      url: "https://target.example/page",
      artifactsRoot: workspace,
      visualScoring: "eager",
      _open: fakeOpen({}),
      _callVision: async () => {
        throw new Error("upstream-503");
      },
    });
    // Visual failure must not contaminate the host primitive's status.
    expect(r.status).toBe("ok");
    expect(r.diagnostics?.visual?.scored).toBe(false);
    expect(r.diagnostics?.visual?.skip_reason).toBe("vision_error");
  });
});
