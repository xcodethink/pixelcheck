/**
 * How long a call waits for a tab that its steps open. In Chromium the
 * request for the tab's page mostly comes before the click ends, and in one
 * click of a hundred a few milliseconds after. In the other browsers it
 * comes after, the later the busier the machine is. What real tabs do is in
 * tests/integration/act-operations.test.ts and other-browsers.test.ts.
 */
import { EventEmitter } from "node:events";
import type { BrowserContext, Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Tabs } from "../src/core/tabs.js";

class FakeContext extends EventEmitter {
  readonly open: Page[] = [];
  pages = (): Page[] => this.open;

  constructor(private readonly browserName = "chromium") {
    super();
  }

  browser(): unknown {
    return { browserType: () => ({ name: () => this.browserName }) };
  }

  tab(url: string): Page {
    const page = Object.assign(new EventEmitter(), {
      url: () => url,
      context: () => this,
      isClosed: () => false,
      opener: async () => null,
      bringToFront: async () => undefined,
      waitForLoadState: async () => undefined,
    }) as unknown as Page;
    this.open.push(page);
    return page;
  }

  /** A new tab as Chromium announces it: its request first, then the tab, then the end of the request. */
  opens(url: string, afterMs: number, answersAfterMs = 5): void {
    const request = {
      isNavigationRequest: () => true,
      frame: () => {
        throw new Error("Frame for this navigation request is not available");
      },
      serviceWorker: () => null,
    };
    setTimeout(() => {
      this.emit("request", request);
      setTimeout(() => {
        this.emit("page", this.tab(url));
        this.emit("requestfinished", request);
      }, answersAfterMs);
    }, afterMs);
  }
}

function given(browser?: string): { context: FakeContext; tabs: Tabs } {
  const context = new FakeContext(browser);
  const first = context.tab("https://shop.example/");
  return { context, tabs: new Tabs(first, context as unknown as BrowserContext, { consoleErrors: [], settle: false }) };
}

describe("a tab that a step opened", () => {
  it("is told on that step when its request comes just after the step has ended", async () => {
    const { context, tabs } = given();
    context.opens("https://shop.example/terms", 5, 40);
    const news = await tabs.news(true);
    expect(news.opened_tabs).toMatchObject([{ index: 1, url: "https://shop.example/terms" }]);
    expect(news.warnings).toEqual([expect.stringContaining("A new tab opened.")]);
    tabs.stop();
  });

  it("is not waited for after a step that opens none", async () => {
    const { context, tabs } = given();
    context.opens("https://shop.example/terms", 5);
    expect(await tabs.news(false)).toEqual({ warnings: [] });
    tabs.stop();
  });

  it("is waited for by the step that goes on in it", async () => {
    const { context, tabs } = given();
    context.opens("https://shop.example/terms", 200);
    await tabs.switchTo(1, 5_000);
    expect(tabs.page.url()).toBe("https://shop.example/terms");
    tabs.stop();
  });

  it("is said not to be there when none comes, within the time of the step", async () => {
    const { tabs } = given();
    const began = Date.now();
    await expect(tabs.switchTo(1, 100)).rejects.toThrow("There is no tab 1. There is one tab open, number 0.");
    expect(Date.now() - began).toBeLessThan(900);
    tabs.stop();
  });
});

/** Firefox, which is waited for alike on every system. The clock is the test's own, so a slow machine changes nothing. */
describe("a tab that a step opened in a browser that asks for it later", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** What is told after a step of `stepMs`, when the tab is asked for `askedAfterMs` after it, and how long that took. */
  const newsAfter = async (stepMs: number, askedAfterMs: number, browser = "firefox"): Promise<{ told: number; waited: number }> => {
    const { context, tabs } = given(browser);
    context.opens("https://shop.example/terms", askedAfterMs);
    const began = Date.now();
    let waited = 0;
    const news = tabs.news(true, stepMs).then((n) => {
      waited = Date.now() - began;
      return n;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const told = (await news).opened_tabs?.length ?? 0;
    tabs.stop();
    return { told, waited };
  };

  it("is told on that step although it comes late, when the step was slow too", async () => {
    expect((await newsAfter(600, 400)).told).toBe(1);
    expect((await newsAfter(300, 250)).told).toBe(1);
  });

  it("is waited for only briefly after a step that was quick", async () => {
    expect((await newsAfter(20, 60)).told).toBe(1);
    const { told, waited } = await newsAfter(20, 1_000);
    expect(told).toBe(0);
    expect(waited).toBeLessThanOrEqual(110);
  });

  it("is not waited for longer after a step that took very long", async () => {
    const { told, waited } = await newsAfter(20_000, 1_000);
    expect(told).toBe(0);
    expect(waited).toBeLessThanOrEqual(510);
  });

  it("does not hold up Chromium, which asks at once", async () => {
    expect((await newsAfter(20_000, 1_000, "chromium")).waited).toBeLessThanOrEqual(40);
  });
});
