/**
 * The tabs of one `act` call: the one its steps work in, the ones that open
 * while it runs, and what each has asked for and logged.
 *
 * A step works in the tab the call opened, or was given, until a `tab` step
 * switches. A tab the page opens is told on the step it opened in, and the
 * call stays where it was: following it by itself would give the steps
 * after it another meaning. Only when the tab in use is gone does the call
 * go on in another, and says so.
 *
 * A download that a page starts is told too, by its file name (downloads.ts).
 */
import type { BrowserContext, Page, Request } from "playwright";

import { browserNameOf, type BrowserName } from "./browser/browser-name.js";
import { settlesWithin } from "./call-scope.js";
import { listenForConsoleErrors, newConsoleErrorLog } from "./console-errors.js";
import { Downloads } from "./downloads.js";
import { clipText } from "./error-text.js";
import { addressOf } from "./failed-load.js";
import { followPage } from "./net-guard/navigation.js";
import { currentNetGuard, runInNetGuardScope } from "./net-guard/scope.js";
import { ownTitle, withinReadLimit } from "./page-read-limit.js";
import { trackRequests, type RequestTracker } from "./page-settle.js";
import { removableListeners } from "./removable-listeners.js";
import { openedByPerson } from "./session/handoff.js";
import type { ConsoleError } from "./types.js";
import { redactUrl } from "./url-redaction.js";

/** One open tab. Its title and address are the page's words. */
export interface TabInfo {
  /** Its place in the row of tabs, from 0. A closed tab moves the later ones up. */
  index: number;
  title: string;
  url: string;
  /** Set on the tab the steps work in. */
  current?: true;
  /** Set on a tab that opened while a person had the browser. */
  opened_by?: "person";
}

/** What happened to the tabs during a step. */
export interface TabNews {
  /** Tabs that opened. */
  opened_tabs?: TabInfo[];
  /** File names of the downloads that started. */
  downloads?: string[];
  warnings: string[];
}

interface Watched {
  consoleErrors: ConsoleError[];
  requests: RequestTracker | undefined;
}

/** How long a step waits for the tab it opened, whose address may be slow to answer. */
const NEW_TAB_LIMIT_MS = 3_000;
/**
 * Chromium asks for a new tab's page before the click that opens the tab
 * ends; one click in a hundred ends up to 5 ms before that.
 */
const CHROMIUM_ASKS_WITHIN_MS = 30;
/**
 * The other browsers ask after it: up to about 10 ms on a machine with
 * nothing else to do, and up to 400 ms on a busy one. There the step takes
 * long too, longer than that in every run measured, so its own time is
 * waited, within these.
 */
const OTHER_BROWSERS_ASK_WITHIN_MS = { least: 100, most: 500 };
/** On Linux WebKit starts a process for the tab first. */
const WEBKIT_ON_LINUX_ASKS_WITHIN_MS = 500;
/** How long after a step that took `stepMs` the request for a new tab's page can come. */
function askWithin(browser: BrowserName, stepMs: number): number {
  if (browser === "chromium") return CHROMIUM_ASKS_WITHIN_MS;
  if (browser === "webkit" && process.platform === "linux") return WEBKIT_ON_LINUX_ASKS_WITHIN_MS;
  const { least, most } = OTHER_BROWSERS_ASK_WITHIN_MS;
  return Math.min(most, Math.max(least, stepMs));
}
/** A step that names a tab that is not there knows of it from somewhere. */
const NAMED_TAB_ASKS_WITHIN_MS = 1_000;
const TITLE_LIMIT_MS = 1_000;
const CLOSE_LIMIT_MS = 2_000;
const NAME_MAX_CHARS = 200;

export interface TabsOptions {
  /** The first tab's console errors, already being gathered. */
  consoleErrors: ConsoleError[];
  /** The call's downloads, when they are listened for since before the first tab had its page. */
  downloads?: Downloads;
  /** Whether the call waits for what a step started, which needs each tab's requests counted. */
  settle: boolean;
  /** Told when the call goes on in another tab. */
  onSwitch?: (page: Page) => void;
}

export class Tabs {
  private readonly watched = new Map<Page, Watched>();
  private readonly stops: Array<() => void> = [];
  /** The call's network guard: what a page announces does not arrive inside the call. */
  private readonly guard = currentNetGuard();
  /** Requests for the document of a tab that is not there yet. */
  private readonly awaited = new Set<Request>();
  private opened: Page[] = [];
  private readonly downloads: Downloads;

  private readonly context: BrowserContext | null;
  private readonly browser: BrowserName;

  constructor(
    private current: Page,
    context: BrowserContext | null,
    private readonly opts: TabsOptions,
  ) {
    // A stand-in for a context, in a test, has no tabs.
    this.context = typeof context?.pages === "function" ? context : null;
    this.downloads = opts.downloads ?? new Downloads();
    this.stops.push(() => this.downloads.stop());
    this.browser = browserNameOf(current);
    this.watch(current, opts.consoleErrors);
    if (!this.context || !context) return;
    for (const page of context.pages()) this.watch(page);
    const listeners = removableListeners(context);
    listeners.on("page", (page: Page) => {
      this.watch(page);
      this.opened.push(page);
    });
    // A new tab is announced only when its address has answered. Its
    // request comes first, and belongs to no frame yet.
    listeners.on("request", (request: Request) => {
      if (request.isNavigationRequest() && !hasFrame(request)) this.awaited.add(request);
    });
    const done = (request: Request): void => void this.awaited.delete(request);
    listeners.on("requestfinished", done);
    listeners.on("requestfailed", done);
    this.stops.push(listeners.removeAll);
  }

  /** The tab the steps work in. */
  get page(): Page {
    return this.current;
  }

  /** What the tab in use has logged since the call began, or since it opened. */
  get consoleErrors(): ConsoleError[] {
    return this.watched.get(this.current)!.consoleErrors;
  }

  /** The requests of the tab in use; undefined when the call does not wait for them. */
  get requests(): RequestTracker | undefined {
    return this.watched.get(this.current)!.requests;
  }

  private all(): Page[] {
    return this.context?.pages() ?? [this.current];
  }

  private watch(page: Page, consoleErrors?: ConsoleError[]): void {
    if (this.watched.has(page)) return;
    const requests = this.opts.settle ? trackRequests(page, { navigations: true }) : undefined;
    if (requests) this.stops.push(() => requests.stop());
    this.downloads.listen(page);
    if (typeof page.on === "function") {
      const listeners = removableListeners(page);
      // Closed while its page was still coming, its request is never said to
      // have finished or failed.
      listeners.on("close", () => {
        for (const request of this.awaited) if (pageOf(request) === page) this.awaited.delete(request);
      });
      this.stops.push(listeners.removeAll);
    }
    const watched = { consoleErrors: consoleErrors ?? [], requests };
    if (!consoleErrors) {
      const log = newConsoleErrorLog();
      watched.consoleErrors = log.entries;
      this.stops.push(listenForConsoleErrors(page, (entry, final) => log.add(entry, final)));
      if (this.guard) runInNetGuardScope(this.guard, () => followPage(page));
    }
    this.watched.set(page, watched);
  }

  private async describe(page: Page): Promise<TabInfo> {
    const title = await withinReadLimit(ownTitle(page), "reading its title", TITLE_LIMIT_MS).catch(() => "");
    return {
      index: this.all().indexOf(page),
      title: clipText(title, NAME_MAX_CHARS),
      url: redactUrl(addressOf(page) || "about:blank"),
      ...(page === this.current ? { current: true as const } : {}),
      ...(openedByPerson(page) ? { opened_by: "person" as const } : {}),
    };
  }

  /** Every open tab, first to last. */
  async list(): Promise<TabInfo[]> {
    return Promise.all(this.all().map((page) => this.describe(page)));
  }

  private use(page: Page): void {
    this.current = page;
    this.opts.onSwitch?.(page);
  }

  private at(index: number): Page {
    const pages = this.all();
    const page = pages[index];
    if (page) return page;
    const there = pages.length === 1 ? "There is one tab open, number 0." : `There are ${pages.length} tabs open, numbered from 0.`;
    throw new Error(`There is no tab ${index}. ${there} A tab step with do: "list" lists them.`);
  }

  /** Go on in the tab at `index`; one that is on its way is waited for. */
  async switchTo(index: number, limitMs: number): Promise<void> {
    if (index >= this.all().length) await this.arrival(limitMs, NAMED_TAB_ASKS_WITHIN_MS);
    const page = this.at(index);
    this.use(page);
    await settlesWithin(page.bringToFront(), TITLE_LIMIT_MS);
  }

  /** Close the tab at `index`, or the one in use, and go on in the one that opened it or the one before it. */
  async close(index: number | undefined): Promise<void> {
    const pages = this.all();
    const page = index === undefined ? this.current : this.at(index);
    if (pages.length === 1) throw new Error("This is the only tab, so it was not closed: there would be none to go on with.");
    if (page !== this.current && openedByPerson(page)) {
      throw new Error(`Tab ${index} was opened by the person who had the browser, so it was not closed. To close it, switch to it first and see what it holds.`);
    }
    if (page === this.current) {
      const next = await this.fallback(page);
      if (!next) throw new Error(`The tab was not closed: the person who had the browser opened the others, and the steps go on in one of those only after a tab step with do: "switch".`);
      this.use(next);
    }
    if (!(await settlesWithin(page.close(), CLOSE_LIMIT_MS))) throw new Error("The tab did not close in time.");
  }

  /**
   * Where to go on when `gone` is not there any more: the tab that opened it,
   * or the one before it. Undefined when a person opened all that are left:
   * the steps go into such a tab only when they switch to it.
   */
  private async fallback(gone: Page): Promise<Page | undefined> {
    const pages = this.all();
    const others = pages.filter((p) => p !== gone && !openedByPerson(p));
    const opener = await gone.opener().catch(() => null);
    if (opener && others.includes(opener)) return opener;
    const at = pages.indexOf(gone);
    return others.filter((p) => pages.indexOf(p) < at).at(-1) ?? others[0];
  }

  /** Wait until no new tab is on its way, at most `limitMs`. One can still be asked for in the first `askWithinMs`. */
  private async arrival(limitMs: number, askWithinMs: number): Promise<void> {
    const began = Date.now();
    const passed = (): number => Date.now() - began;
    while ((this.awaited.size > 0 && passed() < limitMs) || (this.opened.length === 0 && passed() < Math.min(askWithinMs, limitMs))) {
      await new Promise((resolve) => setTimeout(resolve, this.awaited.size > 0 ? 50 : 10));
    }
  }

  /**
   * What happened since the last call: tabs that opened, downloads that
   * started, and whether the tab in use closed itself. Waits for a tab that
   * is on its way, so that it is told on the step that opened it, and after
   * a step that `acted` on the page, and took `stepMs` for it, also for one
   * that is still to be asked for.
   */
  async news(acted: boolean, stepMs = 0): Promise<TabNews> {
    const deadline = Date.now() + NEW_TAB_LIMIT_MS;
    await this.arrival(NEW_TAB_LIMIT_MS, acted ? askWithin(this.browser, stepMs) : 0);
    const news: TabNews = { warnings: [] };

    const started = this.downloads.taken();
    if (started) {
      news.downloads = started.downloads;
      news.warnings.push(started.warning);
    }

    const opened: Page[] = [];
    for (const page of this.opened.splice(0)) {
      if (page.isClosed()) continue;
      // The tab a link opened for a download holds no page at all.
      if (page.url() === "" && news.downloads) await settlesWithin(page.close(), CLOSE_LIMIT_MS);
      else opened.push(page);
    }
    if (opened.length > 0) {
      await Promise.all(
        opened.map((p) => p.waitForLoadState("domcontentloaded", { timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined)),
      );
      news.opened_tabs = (await Promise.all(opened.map((p) => this.describe(p)))).filter((tab) => tab.index !== -1);
    }
    if (news.opened_tabs?.length) {
      const { index } = news.opened_tabs[0]!;
      news.warnings.push(
        `${news.opened_tabs.length === 1 ? "A new tab" : `${news.opened_tabs.length} new tabs`} opened. The steps go on in the tab they were in; ` +
          `to work in the new one, use a tab step with do: "switch" and index: ${index}.`,
      );
    } else delete news.opened_tabs;

    if (this.current.isClosed?.() && this.all().length > 0) {
      const next = await this.fallback(this.current);
      if (next) this.use(next);
      news.warnings.push(
        next
          ? `The tab the steps were in was closed. They go on in tab ${this.all().indexOf(next)}.`
          : 'The tab the steps were in was closed, and the person who had the browser opened the others. To go on in one of them, use a tab step with do: "switch".',
      );
    }
    return news;
  }

  /** Take every listener off again. */
  stop(): void {
    for (const stop of this.stops.splice(0)) stop();
  }
}

/** The page that asked; null while it is not there yet. */
function pageOf(request: Request): Page | null {
  try {
    return request.frame().page();
  } catch {
    return null;
  }
}

function hasFrame(request: Request): boolean {
  try {
    return request.frame() !== null;
  } catch {
    // The request of a page that is not there yet, or of a service worker.
    return request.serviceWorker() !== null;
  }
}
