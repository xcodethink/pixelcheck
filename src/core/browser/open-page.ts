/**
 * Opening a page for the one-shot tools: `see`, `act` and `extract`, and
 * through them `judge`, `compare` and `diagnose`.
 *
 * Each of the three used to carry its own copy of this sequence. With one
 * copy, a change to how a page is opened reaches all three at once.
 *
 * The order is deliberate:
 * - The white-box collector attaches after `newPage`, so its popup listener
 *   does not count the main page, and before `goto`, so the first
 *   navigation's network events are recorded.
 * - The performance collector attaches before `goto`, so its init script
 *   runs before the first paint and LCP / FCP can be measured.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

import type { PerformanceSignalCollector } from "../../agent/signals/performance.js";
import { launchWithBrowserAutoInstall } from "../browser-install.js";
import { CLOSE_LIMIT_MS, closeNow, markerOf } from "./close-on-cancel.js";
import type { GuardProxy } from "../net-guard/proxy.js";
import { gotoChecked, throwIfGuardRefused } from "../net-guard/navigation.js";
import { registerGuard, startScopedGuardProxy } from "../net-guard/scope.js";
import { settleAfterLoad, trackRequests } from "../page-settle.js";
import type { WaitFor } from "../primitives/see.js";
import type { ConsoleError } from "../types.js";
import { newConsoleErrorLog } from "../console-errors.js";
import type { WhiteboxCollector } from "../whitebox-collector.js";

export interface OpenPageConfig {
  url: string;
  viewport: { width: number; height: number };
  locale: string;
  timezone: string;
  userAgent?: string;
  /** Persona network profile, emulated over CDP. Only `see` passes one. */
  networkProfile?: string;
  timeoutMs: number;
  waitFor: WaitFor;
  /** Wait for the page to settle after `load` (the default wait). */
  settle?: boolean;
  /** Called with the new page before it navigates, to listen for what happens while it loads. */
  onPage?: (page: Page) => void;
}

export interface OpenedPage {
  context: BrowserContext;
  page: Page;
  /** False when the settle step ran out of time. Absent when it did not run. */
  settled?: boolean;
  consoleErrors: ConsoleError[];
  whitebox: WhiteboxCollector;
  performance: PerformanceSignalCollector;
  /** Close the context, then the browser. Never throws. */
  close: () => Promise<void>;
}

/** Launch Chromium, installing it first when it is missing, and open the page. */
export async function launchAndOpenPage(
  cfg: OpenPageConfig & { headless: boolean },
): Promise<OpenedPage> {
  const browser = await launchWithBrowserAutoInstall(
    (args) => chromium.launch({ headless: cfg.headless, args }),
    { headless: cfg.headless },
  );
  return openPageOnBrowser(browser, cfg);
}

/**
 * Open the page on a browser the caller launched.
 *
 * When any step throws (most often `goto` timing out on a slow or
 * unreachable page), the browser is closed before the error is re-thrown.
 * The caller only gets `close()` once this returns, so otherwise Chromium
 * would outlive the call inside the long-lived MCP server.
 */
export async function openPageOnBrowser(browser: Browser, cfg: OpenPageConfig): Promise<OpenedPage> {
  try {
    return await openPage(browser, cfg);
  } catch (err) {
    await closeNow(browser, markerOf(browser), CLOSE_LIMIT_MS);
    throw err;
  }
}

/** The `waitUntil` for `goto`. A selector wait navigates to `load`, then waits for the selector. */
export function navigationWaitUntil(
  waitFor: WaitFor | undefined,
): "load" | "domcontentloaded" | "networkidle" {
  if (waitFor === "load" || waitFor === "domcontentloaded" || waitFor === "networkidle") {
    return waitFor;
  }
  return "load";
}

/**
 * Inside an MCP tool call the context goes through the network guard
 * (src/core/net-guard): a proxy that refuses connections to private and
 * metadata addresses, whatever on the page asked for them. Outside one
 * (CLI, library, tests) the context is opened as before.
 */
async function openPage(browser: Browser, cfg: OpenPageConfig): Promise<OpenedPage> {
  const guard = await startScopedGuardProxy();
  try {
    return await openGuardedPage(browser, cfg, guard);
  } catch (err) {
    await guard?.close();
    throw err;
  }
}

async function openGuardedPage(
  browser: Browser,
  cfg: OpenPageConfig,
  guard: GuardProxy | undefined,
): Promise<OpenedPage> {
  const context = await browser.newContext({
    viewport: cfg.viewport,
    locale: cfg.locale,
    timezoneId: cfg.timezone,
    userAgent: cfg.userAgent,
    ...(guard ? { proxy: guard.proxy } : {}),
  });
  registerGuard(context, guard);
  guard?.beginChain(cfg.url);
  const page = await context.newPage();
  cfg.onPage?.(page);

  if (cfg.networkProfile) {
    const { resolveNetworkProfile } = await import("../network-profiles.js");
    const profile = resolveNetworkProfile(cfg.networkProfile);
    if (profile) {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.emulateNetworkConditions", {
        offline: profile.offline,
        downloadThroughput: profile.downloadThroughput,
        uploadThroughput: profile.uploadThroughput,
        latency: profile.latency,
      });
    }
  }

  const { WhiteboxCollector } = await import("../whitebox-collector.js");
  const whitebox = new WhiteboxCollector(context, page);
  whitebox.attach();
  const { PerformanceSignalCollector } = await import("../../agent/signals/performance.js");
  const performance = new PerformanceSignalCollector(page);
  await performance.attach();
  const consoleErrors = recordConsoleErrors(page);
  // Counted from before the navigation, so a request the page sends while
  // it loads holds the settle step until it finishes.
  const requests = cfg.settle ? trackRequests(page) : undefined;

  let settled: boolean | undefined;
  try {
    await gotoChecked(page, cfg.url, { waitUntil: navigationWaitUntil(cfg.waitFor), timeout: cfg.timeoutMs });
    if (typeof cfg.waitFor === "object" && cfg.waitFor.type === "selector") {
      await page.waitForSelector(cfg.waitFor.selector, { timeout: cfg.timeoutMs });
    }
    settled = cfg.settle ? await settleAfterLoad(page, requests) : undefined;
  } finally {
    requests?.stop();
  }
  // The page may have sent the browser somewhere the guard refuses while it settled.
  await throwIfGuardRefused(page);

  return {
    context,
    page,
    ...(settled === undefined ? {} : { settled }),
    consoleErrors,
    whitebox,
    performance,
    close: async () => {
      // A browser that has stopped answering holds close() for 30 s or
      // more; past the limit its process group is killed.
      const closeBoth = async () => {
        await context.close().catch(() => {});
        await browser.close();
      };
      await closeNow({ close: closeBoth }, markerOf(browser), CLOSE_LIMIT_MS);
      await guard?.close();
    },
  };
}

/**
 * Collect console errors, uncaught page errors and failed requests as they
 * happen, with credentials removed from their text and location. The list
 * holds the first distinct ones, within the limits in `console-errors.ts`;
 * `consoleErrorCount(list)` counts all of them.
 */
export function recordConsoleErrors(page: Pick<Page, "on">): ConsoleError[] {
  const log = newConsoleErrorLog();
  const push = (entry: ConsoleError): void => {
    log.add(entry);
  };
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      push({
        type: "console",
        text: msg.text(),
        location: msg.location()?.url,
        timestamp: new Date().toISOString(),
      });
    }
  });
  page.on("pageerror", (err) => {
    push({
      type: "pageerror",
      text: err.message,
      location: err.stack,
      timestamp: new Date().toISOString(),
    });
  });
  page.on("requestfailed", (req) => {
    const failure = req.failure();
    push({
      type: "requestfailed",
      text: `${failure?.errorText ?? "unknown"} ${req.url()}`,
      timestamp: new Date().toISOString(),
    });
  });
  return log.entries;
}
