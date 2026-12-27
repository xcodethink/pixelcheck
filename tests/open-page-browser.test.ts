/**
 * Which browser a page is opened in (src/core/browser/open-page.ts): the one
 * the call names, refused before it starts when it cannot do what is asked.
 */
import type { Browser, BrowserContext, Page } from "playwright";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { chromiumLaunch, launchOther, homeCleared } = vi.hoisted(() => ({
  chromiumLaunch: vi.fn(),
  launchOther: vi.fn(),
  homeCleared: vi.fn(async () => undefined),
}));
vi.mock("playwright", async (original) => ({
  ...(await original<typeof import("playwright")>()),
  chromium: { launch: chromiumLaunch, executablePath: () => "/nowhere/chromium-1/chrome" },
}));
vi.mock("../src/core/browser/other-browsers.js", () => ({ launchOther, homeCleared }));

import { launchAndOpenPage, openPageInSession, type OpenPageConfig } from "../src/core/browser/open-page.js";
import { policyFromEnv } from "../src/core/net-guard/policy.js";
import { closeScope, runWithNetGuard } from "../src/core/net-guard/scope.js";

const CONFIG: OpenPageConfig & { headless: boolean } = {
  url: "https://example.com/",
  viewport: { width: 800, height: 600 },
  locale: "en-US",
  timezone: "UTC",
  timeoutMs: 1_000,
  waitFor: "load",
  headless: true,
};

/** A browser that starts and then opens no page. */
function broken(): { browser: Browser; closed: () => boolean } {
  let closed = false;
  const browser = {
    newContext: async () => {
      throw new Error("no page today");
    },
    close: async () => {
      closed = true;
    },
    once: () => undefined,
  } as unknown as Browser;
  return { browser, closed: () => closed };
}

beforeEach(() => {
  chromiumLaunch.mockReset();
  launchOther.mockReset();
  homeCleared.mockClear();
});

describe("launchAndOpenPage", () => {
  it("starts the browser the call names, and no other", async () => {
    const { browser, closed } = broken();
    const launch = vi.fn(async () => browser);
    launchOther.mockImplementation(async (_name, options, start) => start({ launch }, { ...options, args: ["--mark"] }));
    await expect(launchAndOpenPage({ ...CONFIG, browser: "firefox" })).rejects.toThrow("no page today");
    expect(launchOther.mock.calls[0]![0]).toBe("firefox");
    expect(launch).toHaveBeenCalledWith({ headless: true, args: ["--mark"] });
    expect(chromiumLaunch).not.toHaveBeenCalled();
    // Closed before the failure is told, and what it kept on disk is gone.
    expect(closed()).toBe(true);
    expect(homeCleared).toHaveBeenCalledWith(browser);
  });

  it("holds WebKit to its pages before there is one", async () => {
    const did: string[] = [];
    const context = {
      browser: () => ({ browserType: () => ({ name: () => "webkit" }) }),
      on: () => undefined,
      addInitScript: async () => void did.push("script"),
      route: async () => void did.push("route"),
      newPage: async () => {
        did.push("page");
        throw new Error("no page today");
      },
    };
    launchOther.mockResolvedValue({ ...broken().browser, newContext: async () => context });
    const { scope, result } = runWithNetGuard(policyFromEnv(), () => launchAndOpenPage({ ...CONFIG, url: "http://localhost/", browser: "webkit" }));
    await expect(result).rejects.toThrow("no page today");
    await closeScope(scope);
    expect(did).toEqual(["script", "route", "page"]);
    expect(scope.sites!.allows("https://example.com/")).toBe(false);
  });

  it.each([undefined, "chromium"] as const)("starts Chromium for %s", async (browser) => {
    chromiumLaunch.mockResolvedValue(broken().browser);
    await expect(launchAndOpenPage({ ...CONFIG, browser })).rejects.toThrow("no page today");
    expect(chromiumLaunch).toHaveBeenCalledTimes(1);
    expect(launchOther).not.toHaveBeenCalled();
  });

  it("does not start a browser that cannot imitate the persona's network speed", async () => {
    await expect(launchAndOpenPage({ ...CONFIG, browser: "firefox", networkProfile: "slow-3g" })).rejects.toThrow(
      /network speed \(slow-3g\).*only in Chromium/,
    );
    expect(launchOther).not.toHaveBeenCalled();
  });
});

describe("openPageInSession", () => {
  it("does not go on with Firefox's own page for an address that did not load", async () => {
    const page = {
      url: () => "https://example.com/",
      evaluate: async () => "about:neterror?e=connectionFailure&u=https%3A//example.com/",
      context: () => context,
    } as unknown as Page;
    const context = { browser: () => ({ browserType: () => ({ name: () => "firefox" }) }) } as unknown as BrowserContext;
    await expect(openPageInSession({ page, context }, CONFIG, true)).rejects.toThrow(/did not load, so there is no page to go on with/);
  });
});
