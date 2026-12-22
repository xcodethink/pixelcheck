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
import type { Page } from "playwright";

import { gotoChecked } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { currentNetGuard, runWithNetGuard } from "../src/core/net-guard/scope.js";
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
