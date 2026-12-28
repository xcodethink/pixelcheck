import type { Page } from "playwright";
import { getLogger } from "./logger.js";

const log = getLogger("lazy-scroll");

/** One scroll step while loading lazy content, every 100 ms. */
export const LAZY_SCROLL_STEP_PX = 400;
/** 100 steps: about 10 seconds and 40,000 px, then the scroll stops. */
export const LAZY_SCROLL_MAX_STEPS = 100;
/** How long to wait for that scroll before going on without it. */
const LAZY_SCROLL_WAIT_MS = LAZY_SCROLL_MAX_STEPS * 100 + 5_000;
/** Where the page keeps the scroll's timer and starting point, so the scroll can be stopped when the wait for it ends first. */
const LAZY_SCROLL_STATE_KEY = "__pixelcheckLazyScroll";
/** How long stopping that scroll may take; a page too busy to answer is left as it is. */
const LAZY_SCROLL_STOP_MS = 2_000;
/** Time after the scroll for the requests it started to finish. */
const LAZY_SCROLL_SETTLE_MS = 600;
/** How long to wait for a scroll the page is still making to stop, before taking where it is as where to return to. */
const SCROLL_STILL_MAX_MS = 2_000;

/**
 * How a scroll through the page ended: it reached the bottom, it stopped at
 * the step limit (a page that keeps adding content has no bottom), the page
 * did not finish it in time, or it could not run (the page closed).
 */
export type LazyScrollOutcome = "reached-end" | "step-limit" | "timed-out" | "failed";

/**
 * Scroll down through the page and back, so content drawn only when it
 * scrolls into view (images, lists, whole sections) is on the page before a
 * full-page screenshot. A full-page screenshot does not scroll: without this,
 * that content is missing from it.
 *
 * `returnTo: "top"` ends at the top of the page; `"start"` ends where the
 * page was, for a page that steps after this one go on using.
 *
 * The scroll stops after LAZY_SCROLL_MAX_STEPS steps either way. The steps
 * are counted in the page, where its own code could stop the timer, so a
 * timeout on this side ends the wait as well. Never throws.
 */
export async function scrollForLazyContent(
  page: Page,
  opts: { returnTo: "top" | "start" },
): Promise<LazyScrollOutcome> {
  const toTop = opts.returnTo === "top";
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const scroll = page.evaluate(
      async ({ distance, maxSteps, key, toTop, stillMaxMs }) => {
        return await new Promise<boolean>((resolve) => {
          let startX = toTop ? 0 : window.scrollX;
          let startY = toTop ? 0 : window.scrollY;
          // A scroll the page is still making (a link to an anchor, a
          // smooth scroll of its own) would be cut short by the first step,
          // and the page sent back to a place partway: first wait until the
          // page has not moved for one tick, or stillMaxMs.
          let settling = !toTop;
          let waited = 0;
          let totalHeight = 0;
          let steps = 0;
          const timer = setInterval(() => {
            if (settling) {
              waited += 100;
              const moved = window.scrollX !== startX || window.scrollY !== startY;
              startX = window.scrollX;
              startY = window.scrollY;
              state.x = startX;
              state.y = startY;
              if (moved && waited < stillMaxMs) return;
              settling = false;
            }
            // A page that is still arriving may have no <body> yet. An error
            // here would leave the timer running, and the scroll without an end.
            const scrollHeight = Math.max(
              document.body?.scrollHeight ?? 0,
              document.documentElement?.scrollHeight ?? 0,
            );
            // "instant": a page that asks for smooth scrolling would
            // otherwise animate each step, and the count of steps would run
            // ahead of where the page is.
            window.scrollBy({ top: distance, behavior: "instant" });
            totalHeight += distance;
            steps++;
            const reachedEnd = totalHeight >= scrollHeight + window.innerHeight;
            if (reachedEnd || steps >= maxSteps) {
              clearInterval(timer);
              delete (window as unknown as Record<string, unknown>)[key];
              window.scrollTo({ left: startX, top: startY, behavior: "instant" });
              setTimeout(() => resolve(reachedEnd), 400);
            }
          }, 100);
          const state = { timer, x: startX, y: startY };
          (window as unknown as Record<string, unknown>)[key] = state;
        });
      },
      {
        distance: LAZY_SCROLL_STEP_PX,
        maxSteps: LAZY_SCROLL_MAX_STEPS,
        key: LAZY_SCROLL_STATE_KEY,
        toTop,
        stillMaxMs: SCROLL_STILL_MAX_MS,
      },
    );
    const timedOut = new Promise<"timeout">((resolve) => {
      waitTimer = setTimeout(() => resolve("timeout"), LAZY_SCROLL_WAIT_MS);
    });
    const outcome = await Promise.race([scroll, timedOut]);
    if (outcome !== true) {
      scroll.catch(() => undefined);
      log.warn(
        { maxSteps: LAZY_SCROLL_MAX_STEPS, stepPx: LAZY_SCROLL_STEP_PX, timedOut: outcome === "timeout" },
        "stopped scrolling for lazy content before the end of the page; content further down may not have loaded",
      );
      if (outcome === "timeout") {
        // The scroll's timer may still be running (a busy page slows it
        // down): stop it, so the page does not keep moving while it is
        // photographed, and go back to where the scroll started.
        let stopTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          page
            .evaluate(({ key, toTop }) => {
              const w = window as unknown as Record<string, unknown>;
              const state = w[key] as
                | { timer: ReturnType<typeof setInterval>; x: number; y: number }
                | undefined;
              if (state) clearInterval(state.timer);
              delete w[key];
              if (toTop) window.scrollTo({ left: 0, top: 0, behavior: "instant" });
              else if (state) window.scrollTo({ left: state.x, top: state.y, behavior: "instant" });
            }, { key: LAZY_SCROLL_STATE_KEY, toTop })
            .catch(() => undefined),
          new Promise<void>((resolve) => {
            stopTimer = setTimeout(resolve, LAZY_SCROLL_STOP_MS);
          }),
        ]);
        clearTimeout(stopTimer);
      }
    }
    // Extra settle for any post-scroll fetches to complete
    await page.waitForTimeout(LAZY_SCROLL_SETTLE_MS);
    return outcome === true ? "reached-end" : outcome === "timeout" ? "timed-out" : "step-limit";
  } catch {
    // Page may have closed mid-scroll; not fatal
    return "failed";
  } finally {
    if (waitTimer) clearTimeout(waitTimer);
  }
}
