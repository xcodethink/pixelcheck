/**
 * Tests for the `act` primitive.
 *
 * Three layers (mirrors see.test.ts):
 *   1. Unit tests with the `_open` / `_openStagehand` test seams. Fast, no
 *      real browser. Verifies engine selection, per-step dispatch, error
 *      propagation, stop-on-error vs continue, cost accumulation, artifacts
 *      isolation, schema field plumbing.
 *   2. Integration test with real Chromium against the existing fixture
 *      site. Exercises only the raw-Playwright engine — Stagehand's
 *      cold-start would dominate test time and isn't needed to prove the
 *      step dispatcher works. It is in
 *      tests/integration/primitives-real-browser.test.ts, which runs in the
 *      integration suite where CI installs a browser.
 *   3. note synthesis via `_callVision` seam — never burns real LLM credits.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  act,
  defaultArtifactsRoot,
  pickEngine,
  DEFAULT_PERSONA_ID,
  type ActStep,
  type ActOptions,
  type OpenedPlaywright,
  type OpenedStagehand,
  type PlaywrightOpenFn,
  type StagehandOpenFn,
} from "../../src/core/primitives/act.js";
import type { ConsoleError } from "../../src/core/types.js";
import { RESULT_SCHEMA_VERSION } from "../../src/core/result-schema.js";
import { CostGuard, _setCostGuardForTests } from "../../src/core/cost-guard.js";
import { estimateCost } from "../../src/core/llm.js";
import { DEFAULT_MODELS } from "../../src/core/models.js";
import { meterStagehandCall } from "../../src/core/stagehand-spend.js";

// ─────────────────────────────────────────────────────────────
// Test fakes
// ─────────────────────────────────────────────────────────────

interface FakePageState {
  url: string;
  title: string;
  consoleErrors: ConsoleError[];
  /** Counts each method call so tests can assert dispatch correctness. */
  calls: {
    goto: Array<{ url: string }>;
    click: Array<{ selector: string }>;
    fill: Array<{ selector: string; value: string }>;
    press: Array<{ key: string; selector?: string; timeout?: number }>;
    waitForTimeout: number[];
    waitForSelector: Array<{ selector: string; state?: string }>;
    scroll: Array<{ deltaY?: number; toBottom?: boolean; selector?: string }>;
    screenshot: number;
    title: number;
    evaluate: number;
  };
  /** Selectors that raise on click / fill / wait_for, for error-path tests. */
  errorSelectors?: Set<string>;
}

function makeFakePage(state: FakePageState): import("playwright").Page {
  const page = {
    url: () => state.url,
    title: async () => {
      state.calls.title++;
      return state.title;
    },
    goto: async (url: string) => {
      state.calls.goto.push({ url });
      state.url = url;
    },
    click: async (selector: string) => {
      state.calls.click.push({ selector });
      if (state.errorSelectors?.has(selector)) {
        throw new Error(`fake click failed: ${selector}`);
      }
    },
    fill: async (selector: string, value: string) => {
      state.calls.fill.push({ selector, value });
      if (state.errorSelectors?.has(selector)) {
        throw new Error(`fake fill failed: ${selector}`);
      }
    },
    keyboard: {
      press: async (_key: string) => {
        // recorded via state.calls.press for the no-selector path
      },
    },
    locator: (selector: string) => ({
      first: () => ({
        press: async (key: string, opts?: { timeout?: number }) => {
          state.calls.press.push({ key, selector, timeout: opts?.timeout });
        },
        scrollIntoViewIfNeeded: async () => {
          state.calls.scroll.push({ selector });
        },
      }),
    }),
    waitForTimeout: async (ms: number) => {
      state.calls.waitForTimeout.push(ms);
    },
    waitForSelector: async (selector: string, opts?: { state?: string }) => {
      state.calls.waitForSelector.push({ selector, state: opts?.state });
      if (state.errorSelectors?.has(selector)) {
        throw new Error(`fake waitForSelector failed: ${selector}`);
      }
    },
    screenshot: async () => {
      state.calls.screenshot++;
      return makeTinyPng();
    },
    evaluate: async (_fn: unknown, _arg?: unknown) => {
      state.calls.evaluate++;
      // Odd calls answer the DOM summary's collection call (an object); even
      // calls answer the other evaluate calls with an array.
      if (state.calls.evaluate % 2 === 1) {
        // Pretend this is the dom-summary call (what it collects in the page):
        return {
          title: state.title,
          headings: ["h1: Hello"],
          headingsTotal: 1,
          interactive: [{ tag: "button", id: "", type: "submit", role: "", ariaLabel: "", placeholder: "", href: "", absHref: "", text: "Go", value: "", disabled: false }],
          totalInteractive: 1,
          lines: ["Hello world"],
          textShown: 11,
          textTotal: 11,
          textCapped: false,
        } as unknown;
      }
      return ["h1: Hello"] as unknown;
    },
    on: () => undefined,
  } as unknown as import("playwright").Page;
  return page;
}

function makeTinyPng(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
}

interface FakeOpenArgs {
  url?: string;
  title?: string;
  consoleErrors?: ConsoleError[];
  errorSelectors?: string[];
  /** For Stagehand-engine fakes only. */
  stagehandActImpl?: (instruction: string) => Promise<unknown>;
  /** Force open() to throw before returning. */
  openError?: Error;
}

function fakeOpen(args: FakeOpenArgs = {}): {
  open: PlaywrightOpenFn;
  state: FakePageState;
} {
  const state: FakePageState = {
    url: args.url ?? "https://target.example/",
    title: args.title ?? "Fake Page",
    consoleErrors: args.consoleErrors ?? [],
    errorSelectors: args.errorSelectors ? new Set(args.errorSelectors) : undefined,
    calls: {
      goto: [],
      click: [],
      fill: [],
      press: [],
      waitForTimeout: [],
      waitForSelector: [],
      scroll: [],
      screenshot: 0,
      title: 0,
      evaluate: 0,
    },
  };
  const open: PlaywrightOpenFn = async () => {
    if (args.openError) throw args.openError;
    const page = makeFakePage(state);
    return {
      page,
      context: null,
      consoleErrors: state.consoleErrors,
      close: async () => {},
    } satisfies OpenedPlaywright;
  };
  return { open, state };
}

function fakeOpenStagehand(args: FakeOpenArgs = {}): {
  open: StagehandOpenFn;
  state: FakePageState;
  actCalls: string[];
} {
  const { open: pwOpen, state } = fakeOpen(args);
  const actCalls: string[] = [];
  const open: StagehandOpenFn = async (cfg) => {
    const base = await pwOpen(cfg);
    return {
      ...base,
      stagehandAct: async (instruction: string) => {
        actCalls.push(instruction);
        if (args.stagehandActImpl) return args.stagehandActImpl(instruction);
        return { description: `pretended to ${instruction}` };
      },
    } satisfies OpenedStagehand;
  };
  return { open, state, actCalls };
}

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "act-test-"));
});

afterEach(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

// ─────────────────────────────────────────────────────────────
// Engine selection
// ─────────────────────────────────────────────────────────────

describe("pickEngine", () => {
  it("returns 'playwright' when no act step is present", () => {
    expect(
      pickEngine([
        { type: "goto", url: "https://x/" },
        { type: "click", selector: "a" },
        { type: "note", goal: "anything?" },
      ]),
    ).toBe("playwright");
  });

  it("returns 'stagehand' when any act step is present", () => {
    expect(
      pickEngine([
        { type: "goto", url: "https://x/" },
        { type: "act", instruction: "Click sign up" },
      ]),
    ).toBe("stagehand");
  });

  it("returns 'playwright' for an empty step list", () => {
    expect(pickEngine([])).toBe("playwright");
  });
});

// ─────────────────────────────────────────────────────────────
// Schema field plumbing
// ─────────────────────────────────────────────────────────────

describe("act — schema field plumbing", () => {
  it("returns a schema-stamped result with engine='playwright' for pure-deterministic steps", async () => {
    const { open } = fakeOpen({ url: "https://target/", title: "Hello" });
    const r = await act({
      url: "https://target/",
      steps: [{ type: "click", selector: ".cta" }],
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.schema_version).toBe(RESULT_SCHEMA_VERSION);
    expect(r.engine).toBe("playwright");
    expect(r.url_input).toBe("https://target/");
    expect(r.url_final).toBe("https://target/");
    expect(r.title).toBe("Hello");
    expect(r.status).toBe("ok");
    expect(r.persona_id).toBe(DEFAULT_PERSONA_ID);
    expect(r.cost_usd).toBe(0);
    expect(r.duration_ms).toBeGreaterThanOrEqual(0);
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0]!.status).toBe("ok");
    expect(r.steps[0]!.type).toBe("click");
    expect(r.dom).not.toBeNull();
    expect(r.console).not.toBeNull();
    expect(r.screenshot).not.toBeNull();
    expect(r.screenshot!.path).toContain(workspace);
    expect(fs.existsSync(r.screenshot!.path)).toBe(true);
  });

  it("uses persona viewport / locale / timezone / id when provided", async () => {
    const { open } = fakeOpen({});
    const viewports: Array<{ width: number; height: number }> = [];
    const r = await act({
      url: "https://x/",
      steps: [],
      artifactsRoot: workspace,
      persona: {
        id: "uk-power",
        viewport: { width: 1920, height: 1080 },
        locale: "en-GB",
        timezone: "Europe/London",
      },
      _open: async (cfg) => {
        viewports.push(cfg.viewport);
        return open(cfg);
      },
    });
    expect(r.persona_id).toBe("uk-power");
    // The viewport reaches the browser; the screenshot reports the size of
    // the image file it wrote (the stub returns a 1x1 PNG).
    expect(viewports).toEqual([{ width: 1920, height: 1080 }]);
    expect(r.screenshot!.width).toBe(1);
    expect(r.screenshot!.height).toBe(1);
  });

  it("passes the persona's network profile to the browser, with either engine", async () => {
    const persona = { id: "slow-mobile", network_profile: "slow-3g" };
    const profiles: Array<string | undefined> = [];
    const { open } = fakeOpen({});
    await act({
      url: "https://x/",
      steps: [],
      artifactsRoot: workspace,
      persona,
      _open: async (cfg) => {
        profiles.push(cfg.networkProfile);
        return open(cfg);
      },
    });
    const { open: openStagehand } = fakeOpenStagehand({});
    await act({
      url: "https://x/",
      steps: [{ type: "click", selector: "a" }],
      artifactsRoot: workspace,
      engine: "stagehand",
      persona,
      _openStagehand: async (cfg) => {
        profiles.push(cfg.networkProfile);
        return openStagehand(cfg);
      },
    });
    expect(profiles).toEqual(["slow-3g", "slow-3g"]);
  });

  it("nullifies dom and console when toggles off; still always takes final screenshot", async () => {
    const { open } = fakeOpen({});
    const r = await act({
      url: "https://x/",
      steps: [],
      artifactsRoot: workspace,
      includeDom: false,
      includeConsole: false,
      _open: open,
    });
    expect(r.dom).toBeNull();
    expect(r.console).toBeNull();
    expect(r.screenshot).not.toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// Per-step dispatch
// ─────────────────────────────────────────────────────────────

describe("act — per-step dispatch (deterministic kinds)", () => {
  it("dispatches goto / click / fill / press / wait / wait_for / scroll / screenshot to Page", async () => {
    const { open, state } = fakeOpen({ url: "https://orig/" });
    const steps: ActStep[] = [
      { type: "goto", url: "https://next/" },
      { type: "click", selector: "button.cta" },
      { type: "fill", selector: "input[name=email]", value: "a@b.c" },
      { type: "press", key: "Enter" },
      { type: "wait", ms: 250 },
      { type: "wait_for", selector: "#done", state: "hidden" },
      { type: "scroll", selector: ".footer" },
      { type: "screenshot", label: "after-submit" },
    ];
    const r = await act({
      url: "https://orig/",
      steps,
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.status).toBe("ok");
    expect(r.steps.map((s) => s.status)).toEqual(Array(steps.length).fill("ok"));

    // The fake _open seam takes the place of defaultOpenPlaywright and does
    // not perform the initial navigation (the real defaultOpenPlaywright
    // does — see see.test.ts and act.ts:defaultOpenPlaywright). So the only
    // goto recorded is the explicit step 0.
    expect(state.calls.goto).toEqual([{ url: "https://next/" }]);
    expect(state.calls.click).toEqual([{ selector: "button.cta" }]);
    expect(state.calls.fill).toEqual([{ selector: "input[name=email]", value: "a@b.c" }]);
    expect(state.calls.press).toEqual([]); // top-level keyboard.press path is silent in fake
    // The wait step's 250 ms, then the settle after the scroll that comes
    // before each full-page screenshot: the screenshot step's and the final one.
    expect(state.calls.waitForTimeout).toEqual([250, 600, 600]);
    expect(state.calls.waitForSelector).toEqual([{ selector: "#done", state: "hidden" }]);
    expect(state.calls.scroll).toEqual([{ selector: ".footer" }]);
    expect(state.calls.screenshot).toBeGreaterThanOrEqual(2); // step 7 + final

    // Screenshot step recorded a screenshot artefact per-step.
    const sshot = r.steps[7]!;
    expect(sshot.type).toBe("screenshot");
    expect(sshot.screenshot).toBeDefined();
    expect(sshot.screenshot!.path).toContain("after-submit.png");
    expect(fs.existsSync(sshot.screenshot!.path)).toBe(true);
    // A step capture reports the size of the image it wrote (1x1 stub PNG).
    expect(sshot.screenshot!.width).toBe(1);
    expect(sshot.screenshot!.height).toBe(1);
  });

  it("press without selector goes through page.keyboard.press path", async () => {
    const { open, state } = fakeOpen({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "press", key: "Tab" }],
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.steps[0]!.status).toBe("ok");
    // No locator press call recorded — keyboard.press path is silent in fake.
    expect(state.calls.press).toEqual([]);
  });

  it("scroll to_bottom uses page.evaluate(window.scrollTo)", async () => {
    const { open, state } = fakeOpen({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "scroll", to_bottom: true }],
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.steps[0]!.status).toBe("ok");
    // evaluate() is also called by extractDomSummary and other page probes, so just
    // assert "called at least once" — the dispatch itself succeeded if
    // status is "ok".
    expect(state.calls.evaluate).toBeGreaterThan(0);
  });

  it("press with selector forwards the per-step timeout", async () => {
    const { open, state } = fakeOpen({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "press", key: "Enter", selector: "#search", timeout_ms: 1234 }],
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.steps[0]!.status).toBe("ok");
    expect(state.calls.press).toEqual([
      { key: "Enter", selector: "#search", timeout: 1234 },
    ]);
  });

  it("scroll with no target fails instead of silently passing", async () => {
    const { open } = fakeOpen({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "scroll" }],
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.error).toMatch(/no-op/);
  });
});

describe("act — note step", () => {
  it("calls _callVision seam, returns the note text, and accumulates cost_usd", async () => {
    const { open } = fakeOpen({});
    const visionCalls: string[] = [];
    const models: string[] = [];
    const r = await act({
      url: "https://x/",
      steps: [{ type: "note", goal: "Is the sign-up button visible?" }],
      artifactsRoot: workspace,
      _open: open,
      _callVision: async (req) => {
        visionCalls.push(req.userPrompt);
        models.push(req.model);
        return {
          text: "Yes, a centred 'Sign up' button under the email input.",
          inputTokens: 200,
          outputTokens: 30,
          costUsd: 0.0042,
        };
      },
    });
    expect(visionCalls).toEqual(["Is the sign-up button visible?"]);
    // The default of the library too, not only of the MCP tool.
    expect(models).toEqual([DEFAULT_MODELS.critic]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(r.steps[0]!.note).toBe("Yes, a centred 'Sign up' button under the email input.");
    expect(r.steps[0]!.cost_usd).toBeCloseTo(0.0042, 6);
    expect(r.cost_usd).toBeCloseTo(0.0042, 6);
  });

  it.each([
    ["declines", "The model declined this request.", /The model declined this request\./],
    ["answers nothing", undefined, /empty answer/],
  ])("fails, and counts the cost, when the model %s", async (_, noAnswer, error) => {
    const { open } = fakeOpen({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "note", goal: "anything?" }],
      artifactsRoot: workspace,
      _open: open,
      _callVision: async () => ({ text: "", ...(noAnswer ? { noAnswer } : {}), inputTokens: 200, outputTokens: 0, costUsd: 0.002 }),
    });
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.error).toMatch(error);
    expect(r.steps[0]!.note).toBeUndefined();
    expect(r.cost_usd).toBeCloseTo(0.002, 6);
  });

  it("captures vision failure into status='error' on the note step", async () => {
    const { open } = fakeOpen({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "note", goal: "anything?" }],
      artifactsRoot: workspace,
      _open: open,
      _callVision: async () => {
        throw new Error("ANTHROPIC_API_KEY not set");
      },
    });
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.error).toContain("ANTHROPIC_API_KEY");
    expect(r.cost_usd).toBe(0);
  });
});

describe("act — stagehand path", () => {
  it("invokes stagehandAct with the instruction and records output", async () => {
    const { open, actCalls } = fakeOpenStagehand({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "act", instruction: "Click the Sign Up button" }],
      artifactsRoot: workspace,
      _openStagehand: open,
    });
    expect(r.engine).toBe("stagehand");
    expect(actCalls).toEqual(["Click the Sign Up button"]);
    expect(r.steps[0]!.status).toBe("ok");
    expect(r.steps[0]!.output).toMatchObject({ description: expect.any(String) });
  });

  it("act step error surfaces as step status 'error' and triggers stop_on_error by default", async () => {
    const { open: shOpen } = fakeOpenStagehand({
      stagehandActImpl: async () => {
        throw new Error("Stagehand act failed: element not found");
      },
    });
    const r = await act({
      url: "https://x/",
      steps: [
        { type: "act", instruction: "Click missing thing" },
        { type: "click", selector: ".second" },
      ],
      artifactsRoot: workspace,
      _openStagehand: shOpen,
    });
    expect(r.status).toBe("error");
    expect(r.error).toContain("step 0 (act)");
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.error).toContain("element not found");
    expect(r.steps[1]!.status).toBe("skipped");
  });

  it("Stagehand resolving with success:false is a step error, not a pass", async () => {
    const { open: shOpen, actCalls } = fakeOpenStagehand({
      stagehandActImpl: async () => ({
        success: false,
        message: "No element matched the instruction.",
        actionDescription: "",
        actions: [],
      }),
    });
    const r = await act({
      url: "https://x/",
      steps: [
        { type: "act", instruction: "What is the capital of the moon?" },
        { type: "click", selector: ".second" },
      ],
      artifactsRoot: workspace,
      _openStagehand: shOpen,
    });
    expect(actCalls).toHaveLength(1); // not retried
    expect(r.status).toBe("error");
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.error).toContain("No element matched the instruction");
    expect(r.steps[1]!.status).toBe("skipped");
  });

  it("explicit engine override bypasses pickEngine", async () => {
    const { open, actCalls } = fakeOpenStagehand({});
    const r = await act({
      url: "https://x/",
      steps: [{ type: "click", selector: "a" }],
      artifactsRoot: workspace,
      engine: "stagehand",
      _openStagehand: open,
    });
    expect(r.engine).toBe("stagehand");
    expect(actCalls).toEqual([]); // no act step
  });
});

// ─────────────────────────────────────────────────────────────
// Error semantics
// ─────────────────────────────────────────────────────────────

describe("act — which browser", () => {
  it("opens the page in the one asked for, and names it unless it is Chromium", async () => {
    const asked: unknown[] = [];
    const open: PlaywrightOpenFn = async (cfg) => {
      asked.push(cfg.browser);
      return fakeOpen().open(cfg);
    };
    const base = { url: "https://target.example/", steps: [], artifactsRoot: workspace, _open: open };
    expect((await act({ ...base, browser: "firefox" })).browser).toBe("firefox");
    expect(await act(base)).not.toHaveProperty("browser");
    expect(asked).toEqual(["firefox", undefined]);
  });

  it("runs no natural-language step in another one than Chromium, and says so", async () => {
    const { open, actCalls } = fakeOpenStagehand();
    const opened: unknown[] = [];
    const r = await act({
      url: "https://target.example/",
      steps: [{ type: "act", instruction: "buy" }],
      browser: "firefox",
      artifactsRoot: workspace,
      _openStagehand: (cfg) => {
        opened.push(cfg);
        return open(cfg);
      },
    });
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/^Natural-language steps work only in Chromium, not in Firefox\. Nothing was run\./);
    expect(opened).toEqual([]);
    expect(actCalls).toEqual([]);
  });

  it("does not take Firefox's own page for one that did not load as where a step led", async () => {
    const { open } = fakeOpen();
    const inFirefox: PlaywrightOpenFn = async (cfg) => {
      const opened = await open(cfg);
      const { page } = opened;
      const { goto, evaluate } = page;
      let failed = false;
      return Object.assign(opened, {
        page: Object.assign(page, {
          context: () => ({ browser: () => ({ browserType: () => ({ name: () => "firefox" }) }) }),
          goto: async (url: string) => {
            await goto.call(page, url);
            failed = url.includes("down");
            if (failed) throw new Error("page.goto: NS_ERROR_CONNECTION_REFUSED");
          },
          evaluate: async (fn: unknown, arg?: unknown) =>
            String(fn).includes("documentURI") ? (failed ? "about:neterror?e=connectionFailure" : page.url()) : evaluate.call(page, fn as never, arg),
        }),
      });
    };
    const r = await act({
      url: "https://target.example/",
      steps: [
        { type: "goto", url: "https://down.example/" },
        { type: "goto", url: "https://up.example/" },
      ],
      stopOnError: false,
      browser: "firefox",
      artifactsRoot: workspace,
      _open: inFirefox,
    });
    expect(r.steps.map((s) => s.status)).toEqual(["error", "ok"]);
    expect(r.steps.map((s) => s.navigated_to)).toEqual([undefined, "https://up.example/"]);
  });
});

describe("act — error semantics", () => {
  it("stop_on_error=true (default): subsequent steps are skipped, status='error'", async () => {
    const { open } = fakeOpen({ errorSelectors: ["#bad"] });
    const r = await act({
      url: "https://x/",
      steps: [
        { type: "click", selector: "#first" },
        { type: "click", selector: "#bad" },
        { type: "click", selector: "#third" },
      ],
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.status).toBe("error");
    expect(r.error).toContain("step 1 (click)");
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "error", "skipped"]);
  });

  it("stop_on_error=false: all steps run, status='error' if any failed", async () => {
    const { open } = fakeOpen({ errorSelectors: ["#bad"] });
    const r = await act({
      url: "https://x/",
      steps: [
        { type: "click", selector: "#first" },
        { type: "click", selector: "#bad" },
        { type: "click", selector: "#third" },
      ],
      artifactsRoot: workspace,
      stopOnError: false,
      _open: open,
    });
    expect(r.status).toBe("error");
    expect(r.steps.map((s) => s.status)).toEqual(["ok", "error", "ok"]);
  });

  it("captures open() failure into top-level status='error', steps=[]", async () => {
    const { open } = fakeOpen({ openError: new Error("net::ERR_NAME_NOT_RESOLVED") });
    const r = await act({
      url: "https://broken/",
      steps: [{ type: "click", selector: "x" }],
      artifactsRoot: workspace,
      _open: open,
    });
    expect(r.status).toBe("error");
    expect(r.error).toContain("ERR_NAME_NOT_RESOLVED");
    expect(r.steps).toEqual([]);
    expect(r.dom).toBeNull();
    expect(r.screenshot).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// Artifacts directory
// ─────────────────────────────────────────────────────────────

describe("act — artifacts directory", () => {
  it("creates a unique subdir per call", async () => {
    const a = await act({
      url: "https://x/",
      steps: [],
      artifactsRoot: workspace,
      _open: fakeOpen({}).open,
    });
    const b = await act({
      url: "https://x/",
      steps: [],
      artifactsRoot: workspace,
      _open: fakeOpen({}).open,
    });
    expect(a.artifacts_dir).not.toBe(b.artifacts_dir);
    expect(fs.existsSync(a.artifacts_dir)).toBe(true);
    expect(fs.existsSync(b.artifacts_dir)).toBe(true);
  });

  it("honors AUDIT_ACTS_DIR env override via defaultArtifactsRoot", () => {
    const prev = process.env.AUDIT_ACTS_DIR;
    try {
      process.env.AUDIT_ACTS_DIR = "/tmp/test-acts-override";
      expect(defaultArtifactsRoot()).toBe("/tmp/test-acts-override");
    } finally {
      if (prev === undefined) delete process.env.AUDIT_ACTS_DIR;
      else process.env.AUDIT_ACTS_DIR = prev;
    }
  });

  it("falls back to ~/.pixelcheck/acts when no env override is set", () => {
    const prev = process.env.AUDIT_ACTS_DIR;
    const prevHome = process.env.PIXELCHECK_HOME;
    const prevLegacyHome = process.env.AUDIT_HOME;
    try {
      delete process.env.AUDIT_ACTS_DIR;
      delete process.env.PIXELCHECK_HOME;
      delete process.env.AUDIT_HOME;
      const root = defaultArtifactsRoot();
      expect(root.endsWith(path.join(".pixelcheck", "acts"))).toBe(true);
    } finally {
      if (prev !== undefined) process.env.AUDIT_ACTS_DIR = prev;
      if (prevHome !== undefined) process.env.PIXELCHECK_HOME = prevHome;
      if (prevLegacyHome !== undefined) process.env.AUDIT_HOME = prevLegacyHome;
    }
  });
});

describe("act — what a Stagehand step spends", () => {
  let ledgerDir: string;
  beforeEach(() => {
    ledgerDir = fs.mkdtempSync(path.join(os.tmpdir(), "act-spend-"));
    // Each step below costs 12,000 x $3/M + 400 x $15/M = $0.042.
    _setCostGuardForTests(
      new CostGuard({
        ledgerPath: path.join(ledgerDir, "cost-ledger.json"),
        limits: { maxRunUsd: 0.05, maxDailyUsd: 100 },
        disabled: false,
      }),
    );
  });
  afterEach(() => {
    _setCostGuardForTests(null);
    fs.rmSync(ledgerDir, { recursive: true, force: true });
  });

  /** A Stagehand open path that meters its act calls, as the default one does. */
  function meteredOpen(): { open: StagehandOpenFn; calls: () => number } {
    const { open: pwOpen } = fakeOpen({});
    const used = { input: 0, output: 0 };
    const counters = {
      get metrics() {
        return Promise.resolve({ totalPromptTokens: used.input, totalCompletionTokens: used.output });
      },
    };
    let calls = 0;
    let spent = 0;
    const open: StagehandOpenFn = async (cfg) => ({
      ...(await pwOpen(cfg)),
      stagehandAct: (instruction: string) =>
        meterStagehandCall(
          counters,
          "anthropic/claude-sonnet-4-6",
          async () => {
            calls++;
            used.input += 12_000;
            used.output += 400;
            return { success: true, description: instruction };
          },
          (usd) => {
            spent += usd;
          },
        ),
      takeSpendUsd: () => {
        const usd = spent;
        spent = 0;
        return usd;
      },
    });
    return { open, calls: () => calls };
  }

  it("reports each step's model cost and the total, and stops when the budget is reached", async () => {
    const { open, calls } = meteredOpen();
    const perStep = estimateCost("claude-sonnet-4-6", 12_000, 400);
    const r = await act({
      url: "https://x/",
      steps: [
        { type: "act", instruction: "open the menu" },
        { type: "act", instruction: "click pricing" },
        { type: "act", instruction: "click sign up" },
      ],
      artifactsRoot: workspace,
      _openStagehand: open,
    });
    expect(r.steps[0]!.status).toBe("ok");
    expect(r.steps[0]!.cost_usd).toBeCloseTo(perStep, 10);
    // The second call reaches the $0.05 cap after it acted: it is charged
    // and reported as done. The third is refused before its model call.
    expect(r.steps[1]!.status).toBe("ok");
    expect(r.steps[1]!.cost_usd).toBeCloseTo(perStep, 10);
    expect(r.steps[2]!.status).toBe("error");
    expect(r.steps[2]!.error).toContain("Cost guard tripped");
    expect(r.steps[2]!.cost_usd).toBe(0);
    expect(calls()).toBe(2);
    expect(r.cost_usd).toBeCloseTo(2 * perStep, 10);
  });
});
