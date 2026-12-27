/**
 * The default page wait for `see`, `act` and `extract`: navigate until the
 * `load` event, then give the page a short, bounded time to settle.
 *
 * Waiting for `networkidle` (the old default) fails outright on pages that
 * never stop making requests, such as news sites with live polling, and
 * Playwright's own documentation advises against it. Waiting only for
 * `load` captures client-rendered pages before their content arrives. The
 * settle step sits between the two: it reuses `waitForPageStable` with a
 * total budget of {@link SETTLE_BUDGET_MS} and never fails the call. When
 * the page is still changing, or still shows a loading indicator, at the
 * end of the budget, the result says `may_still_be_loading: true`.
 *
 * A page whose network never goes quiet is not flagged on that alone: a
 * live ticker or analytics beacon keeps requests going on a page whose
 * content is complete. What does hold the wait, within the same budget, is
 * content that is visibly still on its way: a fetch or XHR request of the
 * page that has not finished, an app mount point (`#app`, `#root`, ...)
 * with nothing in it yet, an element whose only text says it is loading,
 * one the page marks as busy, or an empty placeholder block. Any of these
 * still there when the budget runs out flags the result.
 *
 * An explicit `wait_for` keeps its exact meaning and gets no settle step.
 *
 * `act` settles the page the same way after a step that can change it
 * ({@link settleAfterStep}), when the page is captured next: a click that
 * sends a request shows "Processing" until the answer comes.
 */

import type { Frame, Page, Request } from "playwright";
import { LOADING_PLACEHOLDER_TEXTS } from "./i18n.js";
import { waitForPageStable } from "./page-stability.js";
import { withinReadLimit } from "./page-read-limit.js";
import { isUnfinished } from "./unfinished-page.js";

/** The page's own requests for data, counted while they are open. */
export interface RequestTracker {
  /** How many of the counted requests have started and not yet finished. */
  pending(): number;
  /** How many times the page has asked for another document; 0 unless navigations are counted. */
  documents(): number;
  stop(): void;
}

const DATA_REQUEST_TYPES = new Set(["fetch", "xhr"]);

/** Whether the page itself (not a frame in it) is on its way to another document. */
function isPageNavigation(page: Page, r: Request): boolean {
  try {
    return r.isNavigationRequest() && r.frame() === page.mainFrame();
  } catch {
    // A request whose frame is not known yet is not this page's.
    return false;
  }
}

/**
 * Count the page's fetch and XHR requests from now on and, with
 * `navigations`, its requests for the document a navigation leads to.
 * Started before the page is opened, or before a step runs, so a request
 * sent at once is counted. A page object without events (a stand-in) has
 * none.
 */
export function trackRequests(page: Page, opts: { navigations?: boolean } = {}): RequestTracker {
  if (typeof page.on !== "function" || typeof page.off !== "function") {
    return { pending: () => 0, documents: () => 0, stop: () => undefined };
  }
  const open = new Set<Request>();
  let documents = 0;
  const onStart = (r: Request): void => {
    const document = opts.navigations === true && isPageNavigation(page, r);
    if (document) documents++;
    if (document || DATA_REQUEST_TYPES.has(r.resourceType())) open.add(r);
  };
  const onEnd = (r: Request): void => {
    open.delete(r);
  };
  page.on("request", onStart);
  page.on("requestfinished", onEnd);
  page.on("requestfailed", onEnd);
  return {
    pending: () => open.size,
    documents: () => documents,
    stop: () => {
      page.off("request", onStart);
      page.off("requestfinished", onEnd);
      page.off("requestfailed", onEnd);
      open.clear();
    },
  };
}

/**
 * Matches an element whose only text is a loading message: one of the known
 * ones with optional dots ("Loading", "Please wait..."), or one that goes on
 * to say what is loading and ends in dots ("Loading data…"). "Loading docks"
 * and "Loadings…" are not.
 */
const LOADING_SOURCE =
  "^(" +
  LOADING_PLACEHOLDER_TEXTS.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") +
  ")(\\s*(\\.{1,3}|…)?|(?![a-z]).*(\\.{3}|…))$";

/** How long the loading-message check may take: one pass over the page's text. */
const PLACEHOLDER_LIMIT_MS = 1000;

/**
 * Whether the page shows that its content has not arrived: a rendered app
 * mount point with nothing in it, a rendered element whose only text is a
 * loading message ("Loading…", "Loading data…", "Please wait"), also when
 * the element holds an icon or has its dots in elements of their own, an
 * element the page marks as busy (`aria-busy`, a progress bar without a
 * value), or an empty block of class `skeleton` or `shimmer`. Never throws.
 */
async function placeholderShowing(page: Page): Promise<boolean> {
  try {
    // A page that does not answer within the limit shows nothing to wait
    // for here; the stability check has already found it not settled.
    //
    // This callback runs in the page and defines no named function: under
    // tsx, esbuild wraps an arrow function assigned straight to a name in
    // `__name(...)`, which does not exist in the page, and the check would
    // throw. A helper is an arrow function in an array literal, destructured
    // into a name, which esbuild leaves alone.
    // tests/integration/page-checks-under-tsx.test.ts checks it.
    return await withinReadLimit(page.evaluate((loadingSource) => {
      const [rendered] = [
        (el: Element): boolean => {
          const check = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
          return typeof check !== "function" || check.call(el, { checkOpacity: true, checkVisibilityCSS: true });
        },
      ];
      for (const id of ["app", "root", "__next", "__nuxt", "svelte"]) {
        const mount = document.getElementById(id);
        if (mount && mount.childElementCount === 0 && !(mount.textContent ?? "").trim() && rendered(mount)) {
          return true;
        }
      }
      if (!document.body) return false;
      for (const el of Array.from(document.querySelectorAll('[aria-busy="true"],[role="progressbar"]:not([aria-valuenow])'))) {
        if (rendered(el)) return true;
      }
      // One block of these is enough when it stands in for content: it is
      // empty and takes up room. A page may use the class on something
      // finished that has text, or for a sheen over a link or a button.
      for (const el of Array.from(document.querySelectorAll(".skeleton,.shimmer"))) {
        if ((el.textContent ?? "").trim() || el.closest("a,button,[role=button]")) continue;
        const box = el.getBoundingClientRect();
        if (box.width > 0 && box.height > 0 && rendered(el)) return true;
      }
      const LOADING = new RegExp(loadingSource, "i");
      // Each short piece of text, judged by all the text of the element that
      // holds it: "Loading" next to a spinner icon, or followed by dots in
      // their own elements, is still that element's only text.
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const looked = new Set<Element>();
      let node = walker.nextNode();
      for (let i = 0; node && i < 5000; node = walker.nextNode(), i++) {
        const own = (node.nodeValue ?? "").trim();
        if (!own || own.length > 40) continue;
        const el = node.parentElement;
        if (!el || looked.has(el)) continue;
        looked.add(el);
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (text.length <= 40 && LOADING.test(text) && rendered(el)) return true;
      }
      return false;
    }, LOADING_SOURCE), "looking for a loading message", PLACEHOLDER_LIMIT_MS);
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Upper bound on the settle step after a default navigation, in ms. */
export const SETTLE_BUDGET_MS = 3000;

/**
 * The value that stands for the default wait in result-cache keys. It
 * differs from an explicit `"load"`, which has no settle step, so the two
 * never share a cached result.
 */
export const DEFAULT_WAIT_CACHE_KEY = "load+settle";

/**
 * Wait up to {@link SETTLE_BUDGET_MS} for the page to settle. Returns true
 * when the DOM stopped changing, no loading indicator is showing and no
 * content is visibly still on its way (see the module comment); false when
 * the budget ran out first. `requests`, from {@link trackRequests}, adds
 * the page's unfinished data requests to what is waited for. Never throws.
 */
export async function settleAfterLoad(page: Page, requests?: RequestTracker): Promise<boolean> {
  return settle(page, Date.now() + SETTLE_BUDGET_MS, requests);
}

/**
 * The same wait after a step in an open page: up to {@link SETTLE_BUDGET_MS}
 * for what the step started. `requests` must have counted, navigations
 * included, since before the step ran. When the step led to another
 * document, that one is waited for: its `load` event, then its settling. A
 * page that has nothing going on takes about 0.3 s. Never throws.
 */
export async function settleAfterStep(page: Page, requests: RequestTracker): Promise<boolean> {
  const deadline = Date.now() + SETTLE_BUDGET_MS;
  let documents = 0;
  const onNavigated = (frame: Frame): void => {
    if (frame === page.mainFrame()) documents++;
  };
  const watched = typeof page.on === "function" && typeof page.off === "function";
  if (watched) page.on("framenavigated", onNavigated);
  try {
    for (;;) {
      const before = documents;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      // One whose loading was given up is as far as it gets.
      const loaded =
        (await isUnfinished(page)) ||
        (await page.waitForLoadState("load", { timeout: left }).then(
          () => true,
          () => false,
        ));
      if (!loaded) return false;
      // The network phase is skipped: Playwright reports `networkidle` once
      // per document, so after a step it is already in the past, and on a
      // page that keeps polling it would only use up its time.
      const settled = await settle(page, deadline, requests, { skipNetwork: true });
      // A page that went somewhere else meanwhile is a new one to wait for.
      if (documents === before) return settled;
    }
  } catch {
    // Only a page object without these methods (a stand-in) gets here: there
    // is nothing to wait for.
    return true;
  } finally {
    if (watched) page.off("framenavigated", onNavigated);
  }
}

/**
 * The wait for a page that took the place of the one being read: settled as
 * after a step when the call waits that way, and otherwise, for a call with
 * a `wait_for` of its own, only until it has loaded, within the same time.
 */
export async function settleReplaced(page: Page, requests: RequestTracker, waits: boolean): Promise<boolean> {
  if (waits) return settleAfterStep(page, requests);
  await page.waitForLoadState("load", { timeout: SETTLE_BUDGET_MS }).catch(() => undefined);
  return true;
}

/** The wait both use, ending at `deadline`. */
async function settle(
  page: Page,
  deadline: number,
  requests: RequestTracker | undefined,
  opts: { skipNetwork?: boolean } = {},
): Promise<boolean> {
  // waitForPageStable gives its network and DOM phases a third of
  // `timeout` each; the content phase gets its own budget. A third each
  // keeps the whole step within its time.
  const budget = Math.max(0, deadline - Date.now());
  try {
    const report = await waitForPageStable(page, {
      timeout: budget,
      contentReadyTimeout: Math.floor(budget / 3),
      ...opts,
    });
    const onItsWay = async (): Promise<boolean> =>
      (requests?.pending() ?? 0) > 0 || (await placeholderShowing(page));
    if (!(await onItsWay())) return report.domStable && report.contentReady;
    // Wait for one look at which nothing is on its way. A page that polls
    // has such moments between its requests; the decision rests on that
    // look, not on another one that may land on the next poll.
    let waiting = true;
    while (waiting && Date.now() < deadline - 100) {
      await sleep(100);
      waiting = await onItsWay();
    }
    if (waiting) return false;
    // The content arrived: give the page the rest of the budget to render
    // it, checking the DOM and loading indicators again. Content that
    // arrives in the last 300 ms is still flagged: the DOM check needs
    // 300 ms without changes, so there is no time left to see that the
    // content was rendered.
    const left = deadline - Date.now();
    if (left <= 0) return false;
    const after = await waitForPageStable(page, {
      timeout: left * 3,
      skipNetwork: true,
      skipHydration: true,
      contentReadyTimeout: 0,
    });
    return after.domStable && after.contentReady;
  } catch {
    // waitForPageStable does not throw today; if it ever does, a failed
    // settle step must not fail the call.
    return true;
  }
}
