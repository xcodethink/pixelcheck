/**
 * How long a call waits for a tab that its steps open. In Chromium the
 * request for the tab's page mostly comes before the click ends, and in one
 * click of a hundred a few milliseconds after. What real tabs do is in
 * tests/integration/act-operations.test.ts.
 */
import { EventEmitter } from "node:events";
import type { BrowserContext, Page } from "playwright";
import { describe, expect, it } from "vitest";

import { Tabs } from "../src/core/tabs.js";

class FakeContext extends EventEmitter {
  readonly open: Page[] = [];
  pages = (): Page[] => this.open;

  tab(url: string): Page {
    const page = Object.assign(new EventEmitter(), {
      url: () => url,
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

function given(): { context: FakeContext; tabs: Tabs } {
  const context = new FakeContext();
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
