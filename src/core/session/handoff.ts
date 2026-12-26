/**
 * Handing a session's browser to a person, and taking it back.
 *
 * For what PixelCheck does not do itself: answer a CAPTCHA, or sign in with a
 * password nobody should have to give to an AI. From the moment it begins
 * until the person is done, no call can use the session (registry.ts), so
 * nothing is captured, and nothing the person does is written down.
 *
 * How the person says that they are done: a tab of PixelCheck's own, with a
 * button that closes that tab. Its closing is the signal, so closing it by
 * hand is the same. A site cannot give it. Neither tab opened the other, so
 * no script of the site has a handle on this one to press or close it with;
 * and a page that imitates it ends nothing.
 */
import type { BrowserContext, Dialog, Page } from "playwright";

import { blockPageOf, readSigns, type PageSigns } from "../block-page.js";
import { CallCancelledError, settlesWithin } from "../call-scope.js";
import { howLong } from "./errors.js";
import { fullBrowserInstalled } from "./launch.js";

export interface HandoffTimes {
  /** How long the person has. */
  limitMs: number;
  /** How long one `wait_for_human` call waits. */
  waitMs: number;
  /** How often a page that stood in the way is looked at. */
  pollMs: number;
}

export const HANDOFF_TIMES: HandoffTimes = { limitMs: 15 * 60_000, waitMs: 45_000, pollMs: 1_000 };

/** What ended it. `browser_gone`: the window was closed, or the browser crashed, and the session is over. */
export type HandoffEnd = "done" | "block_page_gone" | "timed_out" | "browser_gone";

/** The tab with the button, by its title. */
export const DONE_TAB = "PixelCheck: press Done here";

/** When a window is closed its tabs go one after another, within some 25 ms. */
const WINDOW_CLOSES_MS = 250;
const TAB_CLOSE_LIMIT_MS = 2_000;

const personsTabs = new WeakSet<object>();

/** Whether `page` is a tab that opened while a person had the browser. */
export function openedByPerson(page: object): boolean {
  return personsTabs.has(page);
}

/** Why no window can be opened on this machine; undefined when one can, as far as can be told beforehand. */
export function whyNoWindow(): string | undefined {
  if (!fullBrowserInstalled()) {
    return "The visible browser (full Chromium) is not installed. Ask your user to run `pixelcheck install --headed` in a terminal, then try again.";
  }
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return "This machine has no screen to show a window on (neither DISPLAY nor WAYLAND_DISPLAY is set), so there is nothing a person could use.";
  }
  return undefined;
}

const ENDED: Record<Exclude<HandoffEnd, "browser_gone">, (limitMs: number) => string> = {
  done: () => "The person is done, and the browser is yours again.",
  block_page_gone: () => "The page that stood in the way is gone, and the browser is yours again.",
  timed_out: (limitMs) =>
    `Nobody finished within ${howLong(limitMs)}, so the handoff is over and the browser is yours again. Tell your user, and hand it over again if they still want to do it.`,
};

/** What there is to know after a handoff, and what to do first. */
export function afterHandoff(
  how: Exclude<HandoffEnd, "browser_gone">,
  { limitMs, newTabs, sites }: { limitMs: number; newTabs: number; /** Given when a page was kept from another one. */ sites?: readonly string[] },
): string {
  const tabs = newTabs === 1 ? "1 tab was opened meanwhile. It counts" : `${newTabs} tabs were opened meanwhile. They count`;
  return [
    ENDED[how](limitMs),
    "Look at the page with see before you go on.",
    ...(newTabs > 0
      ? [
          `${tabs} as the person's: a tab step with do: "list" says opened_by: "person", and you have to switch to such a tab before you can use or close it.`,
        ]
      : []),
    ...(sites
      ? [
          `Meanwhile the window was kept from a site that is not one of this session's (${sites.join(", ")}). ` +
            "If the person needed it, such as for a sign-in, close the session and open it again with that site in `sites`; ask them which one.",
        ]
      : []),
  ].join(" ");
}

/** Whether the page asks something of the visitor before it lets them through. */
function standsInTheWay(signs: PageSigns): boolean {
  const kind = blockPageOf(signs)?.kind;
  return kind !== undefined && kind !== "captcha_in_form";
}

/** Nothing on it is taken for the next page: it can still be on its way. */
const isAPage = (signs: PageSigns): boolean => signs.textLength > 0 || signs.somethingVisible;

const escaped = (text: string): string => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

function doneTab(sites: readonly string[] | undefined, limitMs: number, blocked: boolean): string {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>${DONE_TAB}</title>
<style>:root{color-scheme:light dark}body{font:18px/1.5 system-ui,sans-serif;max-width:36em;margin:12vh auto;padding:0 1em}button{font:inherit;font-weight:600;padding:.6em 2em}</style>
<h1>This browser is yours for now</h1>
<p>Your AI assistant has handed it to you. Do what it asked you for in the other tab, then come back here.</p>
<p><button onclick="window.close()">Done</button></p>
<p>Closing this tab does the same.${blocked ? " So does getting past the page that is in the way." : ""} After ${howLong(limitMs)} your assistant gets the browser back in any case.</p>
<p>Until then PixelCheck takes no pictures of this window and writes down nothing you type or visit. After that, your assistant sees the page that is open.</p>${
    sites ? `\n<p>Only these sites open here: ${sites.map(escaped).join(", ")}.</p>` : ""
  }
<p>The window closes when you end your conversation with the assistant.</p></html>`;
}

export interface HandoffSetup {
  context: BrowserContext;
  /** The tab the person is to work in. */
  page: Page;
  /** The only sites that open, to be said to the person. */
  sites: readonly string[] | undefined;
  times: HandoffTimes;
  openTab: () => Promise<Page>;
  /** Called once, when it has ended and before anyone is told: until it settles the browser is still the person's. */
  takeBack: (how: HandoffEnd) => Promise<void>;
}

export class Handoff {
  /** Whether it began on a page that stands in the way, and so ends when that is gone. */
  readonly onBlockPage: boolean;
  private readonly began = performance.now();
  private readonly tabs = new Set<Page>();
  private readonly dialogs = new Set<Dialog>();
  private readonly waiting = new Set<() => void>();
  private readonly limit: NodeJS.Timeout;
  private poll: NodeJS.Timeout | undefined;
  private ending: Promise<void> | undefined;
  private outcome: HandoffEnd | undefined;

  /** Open the tab with the button, bring the person's tab to the front, and let go of the browser. */
  static async begin(setup: HandoffSetup): Promise<Handoff> {
    const { page, sites, times, openTab } = setup;
    const signs = await readSigns(page);
    const blocked = signs !== undefined && standsInTheWay(signs);
    const tab = await openTab();
    try {
      await tab.setContent(doneTab(sites, times.limitMs, blocked));
      await page.bringToFront();
    } catch (err) {
      await settlesWithin(tab.close(), TAB_CLOSE_LIMIT_MS);
      throw err;
    }
    return new Handoff(setup, tab, blocked);
  }

  private constructor(
    private readonly setup: HandoffSetup,
    private readonly doneTab: Page,
    blocked: boolean,
  ) {
    const { context, times } = setup;
    this.onBlockPage = blocked;
    context.on("page", this.onTab);
    context.on("dialog", this.onDialog);
    doneTab.once("close", () => void this.doneTabClosed());
    // The browser stays the person's no longer than this, also when nobody waits.
    this.limit = setTimeout(() => void this.end("timed_out"), times.limitMs);
    this.limit.unref();
    if (blocked) this.lookAgain(0);
  }

  /** The button of the tab, or its closing by hand; or the whole window, which takes the browser with it. */
  private async doneTabClosed(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, WINDOW_CLOSES_MS));
    await this.end(this.setup.context.pages().length > 0 ? "done" : "browser_gone");
  }

  private readonly onTab = (page: Page): void => {
    personsTabs.add(page);
    this.tabs.add(page);
  };

  /** The person answers it. Without a listener Playwright would at once, with no. */
  private readonly onDialog = (dialog: Dialog): void => void this.dialogs.add(dialog);

  /** End it once the page that stood in the way has been gone twice in a row. */
  private lookAgain(gone: number): void {
    if (gone === 2) return void this.end("block_page_gone");
    this.poll = setTimeout(() => {
      void (async () => {
        const { page } = this.setup;
        const signs = page.isClosed() ? undefined : await readSigns(page);
        if (!this.ending) this.lookAgain(signs && isAPage(signs) && !standsInTheWay(signs) ? gone + 1 : 0);
      })();
    }, this.setup.times.pollMs);
    this.poll.unref();
  }

  /** Whether the browser is the caller's again, and what ended the handoff. */
  get ended(): HandoffEnd | undefined {
    return this.outcome;
  }

  /** How long until it ends by itself. */
  get msLeft(): number {
    return Math.max(0, this.began + this.setup.times.limitMs - performance.now());
  }

  /** How many calls are waiting for it to end. */
  get waiters(): number {
    return this.waiting.size;
  }

  /** How many of the tabs that opened during it are still there. */
  get newTabs(): number {
    return [...this.tabs].filter((tab) => !tab.isClosed()).length;
  }

  /** `page` is the tab with the button. */
  isDoneTab(page: Page): boolean {
    return page === this.doneTab;
  }

  /** End it, once. Never rejects. */
  end(how: HandoffEnd): Promise<void> {
    this.ending ??= this.finish(how);
    return this.ending;
  }

  private async finish(how: HandoffEnd): Promise<void> {
    clearTimeout(this.limit);
    clearTimeout(this.poll);
    const { context, takeBack } = this.setup;
    context.off("page", this.onTab);
    context.off("dialog", this.onDialog);
    if (how !== "browser_gone") {
      // One that is left open would hold the page of the next call.
      await settlesWithin(Promise.allSettled([...this.dialogs].map((d) => d.dismiss())), TAB_CLOSE_LIMIT_MS);
      if (!this.doneTab.isClosed()) await settlesWithin(this.doneTab.close(), TAB_CLOSE_LIMIT_MS);
    }
    this.dialogs.clear();
    await takeBack(how).catch(() => undefined);
    this.outcome = how;
    for (const tell of [...this.waiting]) tell();
  }

  /** Wait for its end, at most as long as one call may. Resolves with whether it has ended. */
  wait(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.reject(new CallCancelledError(signal.reason));
    if (this.outcome) return Promise.resolve(true);
    return new Promise((resolve, reject) => {
      const leave = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiting.delete(onEnd);
      };
      const onEnd = (): void => {
        leave();
        resolve(true);
      };
      const onAbort = (): void => {
        leave();
        reject(new CallCancelledError(signal?.reason));
      };
      const timer = setTimeout(() => {
        leave();
        resolve(false);
      }, this.setup.times.waitMs);
      this.waiting.add(onEnd);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
