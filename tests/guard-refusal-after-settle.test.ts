/**
 * A page that goes where the network guard refuses after it settled.
 *
 * The page was opened and settled, and the guard's check after the settle
 * found nothing. Then the page sent the browser to an address the guard
 * refuses: before the capture, or while a model read it for `extract`.
 * What would be read then is the guard's own answer, not the page, so the
 * call fails with what was refused and returns nothing read from it.
 *
 * As in tests/net-guard-navigation.test.ts, the guard's record is written
 * into the call's scope by the test, and the fake page reports its
 * top-level navigation the way Playwright's page events do.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BrowserContext, Page } from "playwright";

import type { OpenedPage } from "../src/core/browser/open-page.js";
import { gotoChecked, isGuardStop, NoAnswerError } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { currentNetGuard, runWithNetGuard } from "../src/core/net-guard/scope.js";
import sharp from "sharp";

import { act } from "../src/core/primitives/act.js";
import { extract } from "../src/core/primitives/extract.js";
import { see } from "../src/core/primitives/see.js";
import { _resetCacheForTests } from "../src/core/result-cache.js";

const policy: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };
const START = "http://127.0.0.1:8123/";
const META = "http://169.254.169.254/latest/meta-data/";
const GUARD_TEXT = "PixelCheck blocked this request: 169.254.169.254 is a cloud metadata endpoint.";
const TOP = { frame: "top" };

/**
 * A page opened with `gotoChecked` inside the current guard scope.
 * `goRefused()` plays the page sending the browser to the metadata
 * address: the guard records the refusal and answers 403 in its place.
 * Its reads return the guard's text, as the browser would show it.
 */
async function openedPage(): Promise<{ page: Page; goRefused: () => void; visited: string[] }> {
  const visited: string[] = [];
  const listeners: Record<string, Array<(x: unknown) => void>> = {};
  const emit = (event: string, x: unknown): void => {
    for (const fn of listeners[event] ?? []) fn(x);
  };
  let at = START;
  const page = {
    on: (event: string, fn: (x: unknown) => void) => {
      (listeners[event] ??= []).push(fn);
    },
    mainFrame: () => TOP,
    goto: async (url: string) => {
      visited.push(url);
      at = url;
      return null;
    },
    url: () => at,
    title: async () => (at === META ? GUARD_TEXT : "Home"),
    screenshot: async () => Buffer.from("not a png"),
    evaluate: async () => {
      throw new Error("no page scripting in this fake");
    },
  };
  await gotoChecked(page as never, START);
  const goRefused = (): void => {
    currentNetGuard()!.blocked.push({ target: "http://169.254.169.254/latest/meta-data/", cls: "metadata" });
    at = META;
    const req = {
      url: () => META,
      isNavigationRequest: () => true,
      frame: () => TOP,
      redirectedFrom: () => null,
      failure: () => null,
    };
    emit("request", req);
    emit("response", { url: () => META, headers: () => ({ "x-pixelcheck-blocked": "metadata" }), request: () => req });
  };
  return { page: page as unknown as Page, goRefused, visited };
}

/**
 * What `act`'s opener returns, for the fake page. With visual scoring and
 * diagnostics off, `act` does not touch the context or the two collectors.
 */
function openedFor(page: Page): OpenedPage {
  return {
    page,
    context: {} as BrowserContext,
    consoleErrors: [],
    whitebox: {} as OpenedPage["whitebox"],
    performance: {} as OpenedPage["performance"],
    close: async () => {},
  };
}

let workspace: string;
beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "guard-after-settle-"));
  _resetCacheForTests();
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("a page that goes where the guard refuses after it settled", () => {
  it("see fails with what was refused, and returns nothing read from the guard's answer", async () => {
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused, visited } = await openedPage();
      // Settled, checked, and then the page moves on before the capture.
      goRefused();
      const r = await see({
        url: START,
        artifactsRoot: workspace,
        cache: false,
        _open: async () => ({ page, consoleErrors: [], close: async () => {} }),
      });
      return { r, visited };
    });
    const { r, visited } = await result;
    expect(r.status).toBe("error");
    expect(r.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.error).toContain("Detail: the page sent the browser there");
    expect(r.title).toBe("");
    expect(r.url_final).toBe(START);
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
    // The page was left for about:blank, as for a refusal while it settled.
    expect(visited.at(-1)).toBe("about:blank");
  });

  it("extract fails when the page moved there while the model read it, and returns no data", async () => {
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      return extract({
        url: START,
        schema: { type: "object", properties: { name: { type: "string" } } },
        artifactsRoot: workspace,
        cache: false,
        _openStagehand: async () => ({
          page,
          context: null,
          consoleErrors: [],
          extract: async () => ({ name: "unused" }),
          readMetrics: async () => ({ extractPromptTokens: 0, extractCompletionTokens: 0 }),
          close: async () => {},
        }),
        // The page sends the browser away while the model reads it; the
        // model then reads the guard's answer.
        _callExtract: async () => {
          goRefused();
          return { name: GUARD_TEXT };
        },
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.data).toBeNull();
    expect(r.title).toBe("");
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  });

  it("act: a step that read the guard's answer fails and keeps nothing it read", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ffffff" } })
      .png()
      .toBuffer();
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      (page as unknown as { screenshot: () => Promise<Buffer> }).screenshot = async () => png;
      return act({
        url: START,
        steps: [{ type: "note", goal: "What does the page say?" }],
        artifactsRoot: workspace,
        _open: async () => openedFor(page),
        // The page moves on while the model looks at it; the model then
        // describes the guard's answer.
        _callVision: (async () => {
          goRefused();
          return { text: GUARD_TEXT, inputTokens: 0, outputTokens: 0, costUsd: 0.001 };
        }) as never,
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.note).toBeUndefined();
    expect(r.steps[0]!.screenshot).toBeUndefined();
    expect(r.steps[0]!.output).toBeUndefined();
    expect(r.cost_usd).toBeCloseTo(0.001);
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  });

  it("act: a step that failed while the page moved there reports the refusal, with stop_on_error off", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ffffff" } })
      .png()
      .toBuffer();
    let calls = 0;
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      (page as unknown as { screenshot: () => Promise<Buffer> }).screenshot = async () => png;
      return act({
        url: START,
        steps: [
          { type: "note", goal: "first" },
          { type: "note", goal: "second" },
        ],
        stopOnError: false,
        artifactsRoot: workspace,
        _open: async () => openedFor(page),
        _callVision: (async () => {
          calls += 1;
          if (calls === 1) {
            // The first step fails on its own, after the page moved on.
            goRefused();
            throw new Error("vision call failed");
          }
          return { text: "a page", inputTokens: 0, outputTokens: 0, costUsd: 0 };
        }) as never,
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.error).toContain("step 0 (note)");
    expect(r.error).toContain("refused http://169.254.169.254");
  });

  it("act: after a step's refusal no later step runs and nothing more is read of the page, with stop_on_error off", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ffffff" } })
      .png()
      .toBuffer();
    let calls = 0;
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      (page as unknown as { screenshot: () => Promise<Buffer> }).screenshot = async () => png;
      return act({
        url: START,
        steps: [
          { type: "note", goal: "first" },
          { type: "note", goal: "second" },
        ],
        stopOnError: false,
        artifactsRoot: workspace,
        _open: async () => openedFor(page),
        _callVision: (async () => {
          calls += 1;
          goRefused();
          return { text: GUARD_TEXT, inputTokens: 0, outputTokens: 0, costUsd: 0 };
        }) as never,
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[1]!.status).toBe("skipped");
    expect(calls).toBe(1);
    // As when a refusal ends the call before any step: no page fields.
    expect(r.url_final).toBe(START);
    expect(r.title).toBe("");
    expect(r.dom).toBeNull();
    expect(r.screenshot).toBeNull();
    expect(r.layout).toBeUndefined();
  });

  it("act: a goto step the guard refuses ends the sequence and nothing more is read of the page", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ffffff" } })
      .png()
      .toBuffer();
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      const fake = page as unknown as {
        screenshot: () => Promise<Buffer>;
        goto: (url: string) => Promise<null>;
      };
      fake.screenshot = async () => png;
      const goto = fake.goto;
      // Going to the metadata address: the guard refuses it, as goRefused plays.
      fake.goto = async (url: string) => {
        if (url === META) {
          goRefused();
          return null;
        }
        return goto(url);
      };
      return act({
        url: START,
        steps: [
          { type: "goto", url: META },
          { type: "wait", ms: 1 },
        ],
        stopOnError: false,
        artifactsRoot: workspace,
        _open: async () => openedFor(page),
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]!.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.steps[1]!.status).toBe("skipped");
    expect(r.url_final).toBe(START);
    expect(r.title).toBe("");
    expect(r.dom).toBeNull();
    expect(r.screenshot).toBeNull();
    expect(r.layout).toBeUndefined();
  });

  it("act: a refusal found while the final page is read returns no console errors", async () => {
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      // The page moves on while act reads its title, after the check before
      // the final read found nothing.
      (page as unknown as { title: () => Promise<string> }).title = async () => {
        goRefused();
        return GUARD_TEXT;
      };
      const opened = openedFor(page);
      opened.consoleErrors.push({
        type: "requestfailed",
        text: "GET http://169.254.169.254/latest/meta-data/ 403 (Forbidden)",
        timestamp: new Date(0).toISOString(),
      });
      return act({
        url: START,
        steps: [{ type: "wait", ms: 1 }],
        artifactsRoot: workspace,
        _open: async () => opened,
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.console).toBeNull();
    expect(JSON.stringify(r)).not.toContain("403 (Forbidden)");
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  });

  it("act: after a step's refusal no diagnostics are collected", async () => {
    let collected = false;
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      const fake = page as unknown as { goto: (url: string) => Promise<null> };
      const goto = fake.goto;
      fake.goto = async (url: string) => {
        if (url === META) {
          goRefused();
          return null;
        }
        return goto(url);
      };
      const opened = openedFor(page);
      // A popup left on the guard's answer.
      opened.whitebox = {
        collect: async () => {
          collected = true;
          return { popups: [{ title: GUARD_TEXT }], network: {}, cookies: [], storage: {} };
        },
      } as never;
      return act({
        url: START,
        steps: [{ type: "goto", url: META }],
        artifactsRoot: workspace,
        _open: async () => opened,
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.steps[0]!.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(collected).toBe(false);
    expect(r.diagnostics).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  });

  it("act: a refusal while diagnostics are collected fails the call and returns no diagnostics", async () => {
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      const opened = openedFor(page);
      // The page moves on while the collector reads it, after every other
      // check found nothing; a popup it reads shows the guard's answer.
      opened.whitebox = {
        collect: async () => {
          goRefused();
          return { popups: [{ title: GUARD_TEXT }], network: {}, cookies: [], storage: {} };
        },
      } as never;
      return act({
        url: START,
        steps: [{ type: "wait", ms: 1 }],
        artifactsRoot: workspace,
        _open: async () => opened,
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.diagnostics).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  });

  it("extract spends nothing when the page had already moved there", async () => {
    let called = false;
    const { result } = runWithNetGuard(policy, async () => {
      const { page, goRefused } = await openedPage();
      goRefused();
      return extract({
        url: START,
        schema: { type: "object", properties: { name: { type: "string" } } },
        artifactsRoot: workspace,
        cache: false,
        _openStagehand: async () => ({
          page,
          context: null,
          consoleErrors: [],
          extract: async () => ({ name: "unused" }),
          readMetrics: async () => ({ extractPromptTokens: 0, extractCompletionTokens: 0 }),
          close: async () => {},
        }),
        _callExtract: async () => {
          called = true;
          return { name: "unused" };
        },
      });
    });
    const r = await result;
    expect(r.status).toBe("error");
    expect(r.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(called).toBe(false);
  });
});

describe("what counts as the guard answering in place of the page", () => {
  it("includes a site that gave no answer, which the guard answers with its own 502", () => {
    expect(isGuardStop(new NoAnswerError("Could not open http://127.0.0.1:3000/"))).toBe(true);
  });

  it("does not include a step's own failure", () => {
    expect(isGuardStop(new Error("vision call failed"))).toBe(false);
  });
});
