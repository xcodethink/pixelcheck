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
 * content is complete.
 *
 * An explicit `wait_for` keeps its exact meaning and gets no settle step.
 */

import type { Page } from "playwright";
import { waitForPageStable } from "./page-stability.js";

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
 * when the DOM stopped changing and no loading indicator is showing, false
 * when the budget ran out first. Never throws.
 */
export async function settleAfterLoad(page: Page): Promise<boolean> {
  // waitForPageStable gives its network and DOM phases a third of
  // `timeout` each; the content phase gets its own budget. A third each
  // keeps the whole step within SETTLE_BUDGET_MS.
  const third = Math.floor(SETTLE_BUDGET_MS / 3);
  try {
    const report = await waitForPageStable(page, {
      timeout: SETTLE_BUDGET_MS,
      contentReadyTimeout: third,
    });
    return report.domStable && report.contentReady;
  } catch {
    // waitForPageStable does not throw today; if it ever does, a failed
    // settle step must not fail the call.
    return true;
  }
}
