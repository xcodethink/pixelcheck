/**
 * The doctor's browser probe has one deadline for the whole probe.
 *
 * Playwright's timeouts cover `launch` and `goto` only. A browser that
 * launches and then never opens a page, or never closes, used to keep
 * `pixelcheck doctor` and the MCP `doctor` tool waiting with no end.
 * Playwright is replaced with a fake here so each stage can be made to hang.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// A plain function, not vi.fn(): vi.fn() with mockReset() reported the
// launch-failure case's rejection as the test's own error even though the
// probe handled it.
const fake = vi.hoisted(() => ({
  launch: async (): Promise<unknown> => {
    throw new Error("no fake browser set");
  },
}));
vi.mock("playwright", () => ({ chromium: { launch: () => fake.launch() } }));

import { launchBrowserProbe } from "../src/commands/doctor.js";

const never = () => new Promise<never>(() => {});

function fakeBrowser(over: { newPage?: () => Promise<unknown>; close?: () => Promise<void> } = {}) {
  const page = {
    goto: vi.fn(async () => null),
    title: vi.fn(async () => "pixelcheck doctor"),
  };
  return {
    newPage: vi.fn(over.newPage ?? (async () => page)),
    close: vi.fn(over.close ?? (async () => {})),
  };
}

beforeEach(() => {
  fake.launch = async () => {
    throw new Error("no fake browser set");
  };
});

describe("doctor browser probe deadline", () => {
  it("passes when the browser opens the test page and closes", async () => {
    const browser = fakeBrowser();
    fake.launch = async () => browser;
    await expect(launchBrowserProbe(1_000)).resolves.toBeUndefined();
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it("gives up when the page never opens, and asks the browser to close", async () => {
    const browser = fakeBrowser({ newPage: never, close: never });
    fake.launch = async () => browser;
    const started = Date.now();
    await expect(launchBrowserProbe(200)).rejects.toThrow("the browser did not finish within 0.2 s");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(browser.close).toHaveBeenCalled();
  });

  it("gives up when closing the browser never finishes", async () => {
    const browser = fakeBrowser({ close: never });
    fake.launch = async () => browser;
    await expect(launchBrowserProbe(200)).rejects.toThrow("did not finish within 0.2 s");
  });

  it("closes a browser whose launch finishes after the deadline", async () => {
    const browser = fakeBrowser();
    let finishLaunch: (b: unknown) => void = () => {};
    fake.launch = () => new Promise((resolve) => (finishLaunch = resolve));
    await expect(launchBrowserProbe(100)).rejects.toThrow("did not finish within 0.1 s");
    expect(browser.close).not.toHaveBeenCalled();
    finishLaunch(browser);
    await vi.waitFor(() => expect(browser.close).toHaveBeenCalledTimes(1));
    expect(browser.newPage).not.toHaveBeenCalled();
  });

  it("still reports a launch failure as itself, before the deadline", async () => {
    fake.launch = async () => {
      throw new Error("browserType.launch: Executable doesn't exist at /x");
    };
    await expect(launchBrowserProbe(5_000)).rejects.toThrow("Executable doesn't exist");
  });
});
