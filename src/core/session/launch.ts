/**
 * The real browser of a session. The rest of the session code sees only
 * {@link SessionBrowser}, so its tests run without one.
 */
import { chromium, type BrowserContext } from "playwright";

import { launchWithBrowserAutoInstall } from "../browser-install.js";
import { killProcessGroup, markerOf } from "../browser/close-on-cancel.js";
import { settlesWithin } from "../call-scope.js";
import { getLogger } from "../logger.js";
import { identityOf, killTree, type ProcessIdentity } from "../process-identity.js";
import type { SessionSettings } from "./options.js";

const log = getLogger("session.launch");

/** How long a killed browser gets to be gone. */
const KILLED_LIMIT_MS = 2_000;

export interface SessionBrowser {
  readonly context: BrowserContext;
  /** The browser's main process, which leads a process group of its own; null when it could not be told. */
  readonly process: ProcessIdentity | null;
  /** Resolves when the browser answers. A hung one never does. */
  ping(): Promise<void>;
  /** Close it; kill it when it has not closed within `graceMs`. Never throws. */
  close(graceMs: number): Promise<void>;
  /** Call `listener` once the browser has gone, however it went. */
  onGone(listener: () => void): void;
}

export interface SessionLaunch extends SessionSettings {
  /** The browser's profile folder. */
  userDataDir: string;
  /** The session's network guard, for Playwright's `proxy` option. */
  proxy: { server: string; username: string; password: string; bypass: string };
}

/**
 * Starts a session's browser. Called inside the session's own call scope,
 * whose signal ends a launch that is under way when the session is closed,
 * and inside its network guard.
 */
export type SessionLauncher = (opts: SessionLaunch) => Promise<SessionBrowser>;

/** The pid of the browser's main process, asked of the browser itself. */
async function browserPid(context: BrowserContext): Promise<number | null> {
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

export const launchSessionBrowser: SessionLauncher = async (opts) => {
  const context = await launchWithBrowserAutoInstall(
    (args) =>
      chromium.launchPersistentContext(opts.userDataDir, {
        headless: opts.headless,
        args,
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
      }),
    { headless: opts.headless },
  );
  const pid = await browserPid(context);
  const identity = pid === null ? null : await identityOf(pid);
  const gone = new Promise<void>((resolve) => context.once("close", () => resolve()));
  return {
    context,
    process: identity,
    // Asks the browser, not a page: a page that is stuck is not a lost session.
    ping: async () => {
      await context.cookies("http://pixelcheck.invalid/");
    },
    close: async (graceMs) => {
      if (await settlesWithin(context.close(), graceMs)) return;
      try {
        const marker = markerOf(context);
        if (pid !== null) await killTree(pid);
        else if (marker) await killProcessGroup(marker);
        log.info({ pid }, "killed a session's browser that did not close");
      } catch (err) {
        log.warn({ pid, err: err instanceof Error ? err.message : String(err) }, "could not kill a session's browser");
      }
      await settlesWithin(gone, KILLED_LIMIT_MS);
    },
    onGone: (listener) => void gone.then(listener),
  };
};
