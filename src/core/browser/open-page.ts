/**
 * Opening a page for the one-shot tools: `see`, `act` and `extract`, and
 * through them `judge`, `compare` and `diagnose`.
 *
 * Each of the three used to carry its own copy of this sequence. With one
 * copy, a change to how a page is opened reaches all three at once.
 *
 * `see` and `act` can also work in a browser session, whose browser and page
 * are there already ({@link openPageInSession}): then the sequence starts at
 * the collectors, and closing takes them off the page and leaves it open.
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
import { waitOutBotCheck } from "../block-page.js";
import { endsWithCall, orCancelled, settlesWithin } from "../call-scope.js";
import { watchFailedLoads } from "../failed-load.js";
import { emulateSpeed, isOffline, setMocks, setOffline, type CheckedMocks } from "../mocks.js";
import { checkBrowser, errorPageOf, refuseUnsupported, type BrowserName } from "./browser-name.js";
import { CLOSE_LIMIT_MS, closeNow, markerOf } from "./close-on-cancel.js";
import { homeCleared, launchOther } from "./other-browsers.js";
import type { GuardProxy } from "../net-guard/proxy.js";
import { keepWebKitLocal } from "../net-guard/local-pages.js";
import { gotoChecked, throwIfGuardRefused } from "../net-guard/navigation.js";
import { beginChainFor, registerGuard, startScopedGuardProxy } from "../net-guard/scope.js";
import { withinReadLimit } from "../page-read-limit.js";
import { settleAfterLoad, settleAfterStep, trackRequests, type RequestTracker } from "../page-settle.js";
import { isUnfinished } from "../unfinished-page.js";
import type { WaitFor } from "../primitives/see.js";
import type { ConsoleError } from "../types.js";
import { listenForConsoleErrors, newConsoleErrorLog } from "../console-errors.js";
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
  /** Rules that answer requests in place of the server. Without them a browser session keeps those it has. */
  mocks?: CheckedMocks;
  /** Cut the connection once the page has loaded. False gives a browser session its connection back. */
  offline?: boolean;
}

export interface OpenedPage {
  context: BrowserContext;
  page: Page;
  /** False when the settle step ran out of time. Absent when it did not run. */
  settled?: boolean;
  /** What the caller should know of how the page opened. */
  warning?: string;
  consoleErrors: ConsoleError[];
  whitebox: WhiteboxCollector;
  performance: PerformanceSignalCollector;
  /** Close the context, then the browser. Never throws. */
  close: () => Promise<void>;
  /** Told when the call goes on in another tab. Only a browser session has a use for it. */
  usePage?: (page: Page) => void;
}

/**
 * Launch the browser and open the page. Chromium is installed first when it
 * is missing; another browser that is missing is refused, and so is one that
 * cannot do what `cfg` asks for, before it starts.
 */
export async function launchAndOpenPage(
  cfg: OpenPageConfig & { headless: boolean; browser?: BrowserName },
): Promise<OpenedPage> {
  const { headless } = cfg;
  const name = checkBrowser(cfg.browser) ?? "chromium";
  refuseUnsupported(name, { networkProfile: cfg.networkProfile });
  const browser =
    name === "chromium"
      ? await launchWithBrowserAutoInstall((args) => chromium.launch({ headless, args }), { headless })
      : await launchOther(name, { headless }, (type, options) => type.launch(options));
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
    await closeBrowser(browser, () => browser.close());
    throw err;
  }
}

/**
 * Close `browser` with `close`. One that has stopped answering holds it for
 * 30 s or more; past the limit its process group is killed.
 */
async function closeBrowser(browser: Browser, close: () => Promise<void>): Promise<void> {
  await closeNow({ close }, markerOf(browser), CLOSE_LIMIT_MS);
  await homeCleared(browser);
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
    // A download is told, not saved.
    acceptDownloads: false,
    ...(guard ? { proxy: guard.proxy } : {}),
  });
  registerGuard(context, guard);
  await keepWebKitLocal(context);
  if (cfg.mocks) await setMocks(context, cfg.mocks);
  guard?.beginChain(cfg.url);
  const page = await context.newPage();
  cfg.onPage?.(page);

  const { consoleErrors, whitebox, performance } = await watchPage(context, page, cfg.networkProfile);
  const { warning, ...loaded } = await load(page, cfg);
  const settled = cfg.offline ? await cutOff(page, loaded.settled) : loaded.settled;

  return {
    context,
    page,
    ...(settled === undefined ? {} : { settled }),
    ...(warning === undefined ? {} : { warning }),
    consoleErrors,
    whitebox,
    performance,
    close: async () => {
      await closeBrowser(browser, async () => {
        await context.close().catch(() => {});
        await browser.close();
      });
      await guard?.close();
    },
  };
}

/** What a call gathers from a page while it has it. */
interface PageWatch {
  consoleErrors: ConsoleError[];
  whitebox: WhiteboxCollector;
  performance: PerformanceSignalCollector;
  /** Take everything off the page again. What was gathered can still be read. Never rejects. */
  stop: () => Promise<void>;
}

/** Load the page at the given network speed from now on, and gather what happens on it. */
async function watchPage(context: BrowserContext, page: Page, networkProfile: string | undefined): Promise<PageWatch> {
  const stops: Array<() => unknown> = [];
  watchFailedLoads(context);
  const stop = async (): Promise<void> => {
    await Promise.allSettled(stops.map(async (s) => s()));
  };
  try {
    if (networkProfile) {
      const { resolveNetworkProfile } = await import("../network-profiles.js");
      const profile = resolveNetworkProfile(networkProfile);
      if (profile) stops.push(await emulateSpeed(context, page, profile));
    }

    const { WhiteboxCollector } = await import("../whitebox-collector.js");
    const whitebox = new WhiteboxCollector(context, page);
    whitebox.attach();
    stops.push(() => whitebox.detach());
    const { PerformanceSignalCollector } = await import("../../agent/signals/performance.js");
    const performance = new PerformanceSignalCollector(page);
    stops.push(() => performance.detach());
    await performance.attach();
    const consoleErrors = recordConsoleErrors(page, stops);
    return { consoleErrors, whitebox, performance, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

/** Open `cfg.url` in `page` and wait for it. `settled` is undefined when that was not asked for. */
async function load(page: Page, cfg: OpenPageConfig): Promise<Pick<OpenedPage, "settled" | "warning">> {
  // Counted from before the navigation, so a request the page sends while
  // it loads holds the settle step until it finishes.
  const requests = cfg.settle ? trackRequests(page) : undefined;
  let settled: boolean | undefined;
  let warning: string | undefined;
  try {
    const limits = { timeout: cfg.timeoutMs, ...endsWithCall() };
    await gotoChecked(page, cfg.url, { waitUntil: navigationWaitUntil(cfg.waitFor), ...limits }, (told) => (warning = told));
    if (typeof cfg.waitFor === "object" && cfg.waitFor.type === "selector") {
      await page.waitForSelector(cfg.waitFor.selector, limits);
    }
    if (cfg.settle) {
      settled = await settleAfterLoad(page, requests);
      // Behind the check is the page that was asked for, to be waited for like it.
      if (await waitOutBotCheck(page, (ms) => orCancelled(page.waitForTimeout(ms)))) {
        await page.waitForLoadState("load", limits).catch(() => undefined);
        settled = await settleAfterLoad(page, requests);
      }
    }
  } finally {
    requests?.stop();
  }
  // The page may have sent the browser somewhere the guard refuses while it settled.
  await throwIfGuardRefused(page);
  return { settled, warning };
}

/** The same for the document `page` already holds. */
async function waitForOpenPage(page: Page, cfg: OpenPageConfig, requests: RequestTracker): Promise<boolean | undefined> {
  const { waitFor } = cfg;
  const limits = { timeout: cfg.timeoutMs, ...endsWithCall() };
  let settled: boolean | undefined;
  if (cfg.settle) settled = await settleAfterStep(page, requests);
  else if (typeof waitFor === "object") await page.waitForSelector(waitFor.selector, limits);
  // One whose loading was given up is as far as it gets, but for its network.
  else if (waitFor === "networkidle" || !(await isUnfinished(page))) await page.waitForLoadState(waitFor, limits);
  await throwIfGuardRefused(page);
  return settled;
}

/** Take the browser offline and give the page a moment to show it. Returns `settled`, or false when the page is still changing. */
async function cutOff(page: Page, settled: boolean | undefined): Promise<boolean | undefined> {
  const requests = trackRequests(page);
  try {
    await withinReadLimit(setOffline(page.context(), true), "taking it offline");
    const quiet = await settleAfterStep(page, requests);
    // Undefined after an explicit wait, which does not say whether the page settled.
    return settled === undefined ? undefined : settled && quiet;
  } finally {
    requests.stop();
  }
}

/** How long taking the collectors off a page may hold up the reply. A page that does not answer never confirms it. */
const DETACH_LIMIT_MS = 1_000;

/** The page of a browser session, as {@link openPageInSession} needs it. */
export interface SessionPage {
  page: Page;
  context: BrowserContext;
  /** Go on in another tab, in this call and the ones after it. */
  usePage?(page: Page): void;
}

/**
 * Open `cfg.url` in the page of a browser session or, with `stay`, look at
 * the document that is in it now. The viewport, language and time zone are
 * the session's own; those in `cfg` are not used. The caller runs this inside
 * the session's network guard. `close()` takes the collectors off the page
 * and leaves the page open.
 */
export async function openPageInSession(
  session: SessionPage,
  cfg: OpenPageConfig,
  stay: boolean,
): Promise<OpenedPage> {
  const { page, context } = session;
  if (stay) {
    // Where the page went by itself since the last call.
    await throwIfGuardRefused(page);
    if (await errorPageOf(page)) {
      const offline = isOffline(context) ? ", and `offline: false`: the session is offline" : "";
      throw new Error(`The last address this session opened did not load, so there is no page to go on with. Pass url to open one${offline}.`);
    }
  }
  cfg.onPage?.(page);
  const starting = watchPage(context, page, cfg.networkProfile);
  let watch: PageWatch;
  try {
    watch = await withinReadLimit(starting, "starting to watch it");
  } catch (err) {
    void starting.then((late) => late.stop()).catch(() => undefined);
    throw err;
  }
  const close = async (): Promise<void> => void (await settlesWithin(watch.stop(), DETACH_LIMIT_MS));
  try {
    if (cfg.mocks) await withinReadLimit(setMocks(context, cfg.mocks), "setting the rules for its requests");
    // A page that is to load first needs the connection until it has.
    if (cfg.offline === false || (cfg.offline && !stay)) await withinReadLimit(setOffline(context, false), "taking it back online");
    let settled: boolean | undefined;
    let warning: string | undefined;
    if (stay) {
      const requests = trackRequests(page, { navigations: true });
      try {
        settled = await waitForOpenPage(page, cfg, requests);
      } finally {
        requests.stop();
      }
    } else {
      beginChainFor(page, cfg.url);
      ({ settled, warning } = await load(page, cfg));
    }
    if (cfg.offline) settled = await cutOff(page, settled);
    const { consoleErrors, whitebox, performance } = watch;
    return {
      context,
      page,
      ...(settled === undefined ? {} : { settled }),
      ...(warning === undefined ? {} : { warning }),
      consoleErrors,
      whitebox,
      performance,
      close,
      usePage: (next) => session.usePage?.(next),
    };
  } catch (err) {
    await close();
    throw err;
  }
}

/**
 * Collect console errors, failed assertions, uncaught page errors and
 * failed requests as they happen, each problem once (see
 * `listenForConsoleErrors`), with credentials removed from their text and
 * location. The list holds the first distinct ones, within the limits in
 * `console-errors.ts`; `consoleErrorCount(list)` counts all of them.
 * `stops` gets a function that stops listening.
 */
export function recordConsoleErrors(page: Pick<Page, "on">, stops: Array<() => unknown> = []): ConsoleError[] {
  const log = newConsoleErrorLog();
  stops.push(listenForConsoleErrors(page, (entry, final) => log.add(entry, final)));
  return log.entries;
}
