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
 * with nothing in it yet, or an element whose only text says it is
 * loading. Any of these still there when the budget runs out flags the
 * result.
 *
 * An explicit `wait_for` keeps its exact meaning and gets no settle step.
 */

import type { Page, Request } from "playwright";
import { LOADING_PLACEHOLDER_TEXTS } from "./i18n.js";
import { waitForPageStable } from "./page-stability.js";

/** The page's own data requests, counted while they are open. */
export interface RequestTracker {
  /** How many fetch and XHR requests have started and not yet finished. */
  pending(): number;
  stop(): void;
}

const DATA_REQUEST_TYPES = new Set(["fetch", "xhr"]);

/**
 * Count the page's fetch and XHR requests from now on. Started before the
 * page is opened, so a request the page sends while it loads is counted.
 * A page object without events (a stand-in) has none.
 */
export function trackRequests(page: Page): RequestTracker {
  if (typeof page.on !== "function" || typeof page.off !== "function") {
    return { pending: () => 0, stop: () => undefined };
  }
  const open = new Set<Request>();
  const onStart = (r: Request): void => {
    if (DATA_REQUEST_TYPES.has(r.resourceType())) open.add(r);
  };
  const onEnd = (r: Request): void => {
    open.delete(r);
  };
  page.on("request", onStart);
  page.on("requestfinished", onEnd);
  page.on("requestfailed", onEnd);
  return {
    pending: () => open.size,
    stop: () => {
      page.off("request", onStart);
      page.off("requestfinished", onEnd);
      page.off("requestfailed", onEnd);
      open.clear();
    },
  };
}

/** Matches an element whose only text is a loading message, with optional dots. */
const LOADING_SOURCE =
  "^(" +
  LOADING_PLACEHOLDER_TEXTS.map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") +
  ")\\s*(\\.{1,3}|…)?$";

/**
 * Whether the page shows that its content has not arrived: an app mount
 * point with nothing in it, or a rendered element whose only text is a
 * loading message ("Loading…", "Please wait"). Never throws.
 */
async function placeholderShowing(page: Page): Promise<boolean> {
  try {
    return await page.evaluate((loadingSource) => {
      for (const id of ["app", "root", "__next", "__nuxt", "svelte"]) {
        const mount = document.getElementById(id);
        if (mount && mount.childElementCount === 0 && !(mount.textContent ?? "").trim()) return true;
      }
      const LOADING = new RegExp(loadingSource, "i");
      const all = document.body ? document.body.getElementsByTagName("*") : [];
      for (let i = 0; i < all.length && i < 5000; i++) {
        const el = all[i]!;
        if (el.childElementCount > 0) continue;
        const text = (el.textContent ?? "").trim();
        if (text.length > 24 || !LOADING.test(text)) continue;
        const check = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
        if (typeof check !== "function" || check.call(el, { checkOpacity: true, checkVisibilityCSS: true })) {
          return true;
        }
      }
      return false;
    }, LOADING_SOURCE);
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
  const deadline = Date.now() + SETTLE_BUDGET_MS;
  // waitForPageStable gives its network and DOM phases a third of
  // `timeout` each; the content phase gets its own budget. A third each
  // keeps the whole step within SETTLE_BUDGET_MS.
  const third = Math.floor(SETTLE_BUDGET_MS / 3);
  try {
    const report = await waitForPageStable(page, {
      timeout: SETTLE_BUDGET_MS,
      contentReadyTimeout: third,
    });
    const onItsWay = async (): Promise<boolean> =>
      (requests?.pending() ?? 0) > 0 || (await placeholderShowing(page));
    if (!(await onItsWay())) return report.domStable && report.contentReady;
    while (Date.now() < deadline - 100 && (await onItsWay())) await sleep(100);
    if (await onItsWay()) return false;
    // The content arrived: give the page the rest of the budget to render
    // it, checking the DOM and loading indicators again.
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
