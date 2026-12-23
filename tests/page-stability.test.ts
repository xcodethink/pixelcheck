/**
 * Tests for src/core/page-stability.ts — Layer 1 stability gate.
 * Mocks Playwright's Page object so tests run instantly without launching
 * Chromium. Each phase (network idle / DOM stable / hydration) has its own
 * test path covering happy path + timeout + closed-page error + assumed-stable
 * fallback.
 */

import { describe, it, expect, vi } from "vitest";
import { waitForPageStable } from "../src/core/page-stability.js";
import type { Page } from "playwright";

interface PageMockHooks {
  waitForLoadState?: (state: string, opts?: unknown) => Promise<void>;
  evaluate?: (...args: unknown[]) => Promise<unknown>;
}

function makePage(hooks: PageMockHooks = {}): Page {
  return {
    waitForLoadState: hooks.waitForLoadState ?? (async () => undefined),
    evaluate: hooks.evaluate ?? (async () => true),
  } as unknown as Page;
}

describe("waitForPageStable — happy path", () => {
  it("returns all-true when every phase resolves green", async () => {
    const page = makePage({
      waitForLoadState: async () => undefined,
      evaluate: async () => true,
    });
    const r = await waitForPageStable(page);
    expect(r.networkIdle).toBe(true);
    expect(r.domStable).toBe(true);
    expect(r.hydrated).toBe(true);
    expect(r.contentReady).toBe(true);
    expect(r.totalMs).toBeGreaterThanOrEqual(0);
  });
});

describe("waitForPageStable — networkIdle phase", () => {
  it("flags networkIdle=false when waitForLoadState rejects (timeout)", async () => {
    const page = makePage({
      waitForLoadState: async () => {
        throw new Error("Timeout 2666ms exceeded");
      },
      evaluate: async () => true,
    });
    const r = await waitForPageStable(page);
    expect(r.networkIdle).toBe(false);
    // Other phases still ran
    expect(r.domStable).toBe(true);
    expect(r.hydrated).toBe(true);
  });

  it("skips networkIdle when skipNetwork=true", async () => {
    const calls: string[] = [];
    const page = makePage({
      waitForLoadState: async (state: string) => {
        calls.push(state);
      },
    });
    const r = await waitForPageStable(page, { skipNetwork: true });
    expect(calls).toEqual([]);
    expect(r.networkIdle).toBe(false);
  });
});

describe("waitForPageStable — DOM phase", () => {
  it("reflects evaluate() returning true (DOM settled)", async () => {
    const page = makePage({ evaluate: async () => true });
    const r = await waitForPageStable(page, { skipNetwork: true, skipHydration: true });
    expect(r.domStable).toBe(true);
  });

  it("reflects evaluate() returning false (DOM kept mutating until deadline)", async () => {
    let callIdx = 0;
    const page = makePage({
      evaluate: async () => {
        callIdx++;
        // First call = DOM phase → return false (mutating)
        if (callIdx === 1) return false;
        // Second call = hydration phase → return true
        return true;
      },
    });
    const r = await waitForPageStable(page, { skipNetwork: true });
    expect(r.domStable).toBe(false);
    expect(r.hydrated).toBe(true);
  });

  it("reports domStable=false when page is closed mid-evaluate", async () => {
    let callIdx = 0;
    const page = makePage({
      evaluate: async () => {
        callIdx++;
        if (callIdx === 1) {
          throw new Error("Target page, context or browser has been closed");
        }
        return true;
      },
    });
    const r = await waitForPageStable(page, { skipNetwork: true });
    expect(r.domStable).toBe(false);
  });

  it("assumes domStable=true when evaluate throws unrelated error", async () => {
    let callIdx = 0;
    const page = makePage({
      evaluate: async () => {
        callIdx++;
        if (callIdx === 1) throw new Error("CSP blocked unsafe-eval");
        return true;
      },
    });
    const r = await waitForPageStable(page, { skipNetwork: true });
    expect(r.domStable).toBe(true);
  });

  it("skips DOM phase when skipDom=true", async () => {
    let domCalls = 0;
    const page = makePage({
      evaluate: async () => {
        domCalls++;
        return true;
      },
    });
    const r = await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipContentReady: true,
    });
    // Only the hydration evaluate ran
    expect(domCalls).toBe(1);
    expect(r.domStable).toBe(false);
  });
});

describe("waitForPageStable — hydration phase", () => {
  it("reflects evaluate() return value", async () => {
    let idx = 0;
    const page = makePage({
      evaluate: async () => {
        idx++;
        if (idx === 1) return true; // DOM
        return false; // hydration says not hydrated
      },
    });
    const r = await waitForPageStable(page, { skipNetwork: true });
    expect(r.hydrated).toBe(false);
  });

  it("assumes hydrated=true when hydration evaluate throws", async () => {
    let idx = 0;
    const page = makePage({
      evaluate: async () => {
        idx++;
        if (idx === 1) return true; // DOM ok
        throw new Error("Execution context was destroyed");
      },
    });
    const r = await waitForPageStable(page, { skipNetwork: true });
    expect(r.hydrated).toBe(true);
  });

  it("skips hydration when skipHydration=true", async () => {
    let calls = 0;
    const page = makePage({
      evaluate: async () => {
        calls++;
        return true;
      },
    });
    const r = await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipHydration: true,
      skipContentReady: true,
    });
    expect(calls).toBe(0);
    expect(r.hydrated).toBe(false);
  });
});

describe("waitForPageStable — content-readiness phase", () => {
  it("reflects evaluate() returning true (no skeleton / skeleton cleared)", async () => {
    const page = makePage({ evaluate: async () => true });
    const r = await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipHydration: true,
    });
    expect(r.contentReady).toBe(true);
  });

  it("reflects evaluate() returning false (skeleton never cleared before timeout)", async () => {
    const page = makePage({ evaluate: async () => false });
    const r = await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipHydration: true,
    });
    expect(r.contentReady).toBe(false);
  });

  it("assumes contentReady=true when evaluate throws (CSP / closed context)", async () => {
    const page = makePage({
      evaluate: async () => {
        throw new Error("CSP blocked unsafe-eval");
      },
    });
    const r = await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipHydration: true,
    });
    expect(r.contentReady).toBe(true);
  });

  it("skips content-readiness when skipContentReady=true", async () => {
    let calls = 0;
    const page = makePage({
      evaluate: async () => {
        calls++;
        return true;
      },
    });
    const r = await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipHydration: true,
      skipContentReady: true,
    });
    expect(calls).toBe(0);
    expect(r.contentReady).toBe(false);
  });

  it("forwards contentReadyTimeout to the content-readiness evaluate", async () => {
    const page = makePage({ evaluate: vi.fn(async () => true) });
    await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipHydration: true,
      contentReadyTimeout: 5000,
    });
    const evalMock = page.evaluate as unknown as ReturnType<typeof vi.fn>;
    // Only the content-readiness evaluate ran: (fn, contentBudget)
    expect(evalMock.mock.calls[0][1]).toBe(5000);
  });
});

describe("waitForPageStable — totalMs accounting", () => {
  it("totalMs is non-negative and bounded by deltas of Date.now", async () => {
    const page = makePage();
    const before = Date.now();
    const r = await waitForPageStable(page, {
      skipNetwork: true,
      skipDom: true,
      skipHydration: true,
    });
    const after = Date.now();
    expect(r.totalMs).toBeGreaterThanOrEqual(0);
    expect(r.totalMs).toBeLessThanOrEqual(after - before + 50);
  });
});

describe("waitForPageStable — phase timeout division", () => {
  it("forwards a phase timeout = floor(opt.timeout / 3) to waitForLoadState", async () => {
    let captured = -1;
    const page = makePage({
      waitForLoadState: async (_state: string, opts?: unknown) => {
        captured = (opts as { timeout: number }).timeout;
      },
      evaluate: async () => true,
    });
    await waitForPageStable(page, { timeout: 9000 });
    expect(captured).toBe(3000);
  });

  it("forwards waitMs to the DOM evaluate (= phaseTimeout)", async () => {
    const page = makePage({
      evaluate: vi.fn(async () => true),
    });
    await waitForPageStable(page, { timeout: 9000, skipNetwork: true });
    const evalMock = page.evaluate as unknown as ReturnType<typeof vi.fn>;
    // First call is DOM phase: (fn, waitMs)
    expect(evalMock.mock.calls[0][1]).toBe(3000);
  });
});

describe("waitForPageStable — a page that does not answer", () => {
  // A page busy with a script of its own, or navigating to an address that
  // has not answered, never runs a script sent to it.
  it("ends each phase at its limit and reports the page as not settled", async () => {
    let calls = 0;
    const page = makePage({
      evaluate: () => {
        calls++;
        return new Promise(() => {});
      },
    });
    const started = Date.now();
    const r = await waitForPageStable(page, { timeout: 300, contentReadyTimeout: 100 });
    // The DOM phase waits its 100 ms plus a second for the page to answer.
    expect(Date.now() - started).toBeLessThan(2500);
    expect(r.domStable).toBe(false);
    expect(r.hydrated).toBe(false);
    expect(r.contentReady).toBe(false);
    // The phases after the first unanswered script are not run.
    expect(calls).toBe(1);
  });
});

