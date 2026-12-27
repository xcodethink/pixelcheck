/**
 * The real browser of a session. The rest of the session code sees only
 * {@link SessionBrowser}, so its tests run without one.
 */
import { existsSync } from "node:fs";
import { chromium, type BrowserContext, type BrowserType, type LaunchOptions, type Page } from "playwright";

import { launchWithBrowserAutoInstall } from "../browser-install.js";
import { killProcessGroup, markerOf } from "../browser/close-on-cancel.js";
import { browserProcess, homeCleared, launchOther } from "../browser/other-browsers.js";
import { settlesWithin } from "../call-scope.js";
import { getLogger } from "../logger.js";
import { keepWebKitLocal } from "../net-guard/local-pages.js";
import { identityOf, killTree, type ProcessIdentity } from "../process-identity.js";
import type { SessionSettings } from "./options.js";
import { watchStorage, type StorageChange } from "./saved-login.js";
import { keepToSites, type SiteScope } from "./site-scope.js";

const log = getLogger("session.launch");

/** How long a killed browser gets to be gone. */
const KILLED_LIMIT_MS = 2_000;

export interface SessionBrowser {
  readonly context: BrowserContext;
  /** The browser's main process, which leads a process group of its own; null when it could not be told. */
  readonly process: ProcessIdentity | null;
  /** Resolves when the browser answers. A hung one never does. */
  ping(): Promise<void>;
  /** Call `changed` for each change `page` makes to its localStorage. */
  watchStorage(page: Page, changed: (change: StorageChange) => void): Promise<void>;
  /**
   * Close it; kill it when it has not closed within `graceMs`. Returns
   * whether it closed by itself, and so has written its cookies and storage
   * to the profile. Never throws.
   */
  close(graceMs: number): Promise<boolean>;
  /** Call `listener` once the browser has gone, however it went. */
  onGone(listener: () => void): void;
}

export interface SessionLaunch extends SessionSettings {
  /** The browser's profile folder. */
  userDataDir: string;
  /** Where its tabs may go; anywhere without it. */
  siteScope?: SiteScope;
  /** The session's network guard, for Playwright's `proxy` option. */
  proxy: { server: string; username: string; password: string; bypass: string };
}

/**
 * Starts a session's browser. Called inside the session's own call scope,
 * whose signal ends a launch that is under way when the session is closed,
 * and inside its network guard.
 */
export type SessionLauncher = (opts: SessionLaunch) => Promise<SessionBrowser>;

/** The pid of the browser's main process; Chromium is asked for it. */
async function browserPid(context: BrowserContext, browser: SessionSettings["browser"]): Promise<number | null> {
  if (browser !== undefined) return browserProcess(context, markerOf(context));
  try {
    const cdp = await context.browser()!.newBrowserCDPSession();
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    await cdp.detach();
    return processInfo.find((p) => p.type === "browser")?.id ?? null;
  } catch (err) {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not tell the browser's process");
    return null;
  }
}

/** Whether the browser that can show a window is installed, next to the smaller one that cannot. */
export function fullBrowserInstalled(): boolean {
  return existsSync(chromium.executablePath());
}

export const launchSessionBrowser: SessionLauncher = async (opts) => {
  const { browser, headless } = opts;
  // Chromium's two builds encrypt cookies with keys of their own, and each
  // deletes from a profile what it cannot read. So a saved profile is opened
  // with one of them, window or not: the one that can do both, if it is there.
  const channel = opts.profile !== undefined && fullBrowserInstalled() ? "chromium" : undefined;
  const open = (type: BrowserType, options: LaunchOptions): Promise<BrowserContext> =>
    type.launchPersistentContext(opts.userDataDir, {
      ...options,
      headless,
      channel,
      viewport: opts.viewport,
      locale: opts.locale,
      timezoneId: opts.timezone,
      userAgent: opts.userAgent,
      proxy: opts.proxy,
      // A download is told, not saved.
      acceptDownloads: false,
      // The server closes its sessions itself when a signal ends it.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
  const context =
    browser === undefined
      ? await launchWithBrowserAutoInstall((args) => open(chromium, { args }), { headless })
      : await launchOther(browser, { headless }, open);
  try {
    // Only Chromium can: the registry opens no other browser with a list of sites.
    if (opts.siteScope) await keepToSites(context, opts.siteScope);
    await keepWebKitLocal(context);
  } catch (err) {
    await context.close().catch(() => undefined);
    throw new Error("The browser could not be told which sites it may open, so it was closed.", { cause: err });
  }
  const pid = await browserPid(context, browser);
  const identity = pid === null ? null : await identityOf(pid);
  const gone = new Promise<void>((resolve) => context.once("close", () => resolve()));
  return {
    context,
    process: identity,
    // Asks the browser, not a page: a page that is stuck is not a lost session.
    ping: async () => {
      await context.cookies("http://pixelcheck.invalid/");
    },
    watchStorage: (page, changed) => watchStorage(context, page, changed),
    close: async (graceMs) => {
      if (await settlesWithin(context.close(), graceMs)) {
        await homeCleared(context);
        return true;
      }
      try {
        const marker = markerOf(context);
        if (pid !== null) await killTree(pid);
        else if (marker) await killProcessGroup(marker);
        log.info({ pid }, "killed a session's browser that did not close");
      } catch (err) {
        log.warn({ pid, err: err instanceof Error ? err.message : String(err) }, "could not kill a session's browser");
      }
      await settlesWithin(gone, KILLED_LIMIT_MS);
      await homeCleared(context);
      return false;
    },
    onGone: (listener) => void gone.then(listener),
  };
};
