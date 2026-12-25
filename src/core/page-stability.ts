/**
 * Page Stability Gate — Layer 1 of the Reliability Stack.
 *
 * Waits for the page to reach a stable state before executing AI-driven
 * actions (act/extract/observe). This eliminates ~40% of Stagehand failures
 * caused by operating on pages that haven't finished loading, hydrating,
 * or laying out.
 *
 * Four-phase gate:
 *   1. Network idle — no pending requests for 500ms
 *   2. DOM stable — no mutations for 300ms
 *   3. Framework hydration — SPA-specific signals (Next.js, Astro, Nuxt, etc.)
 *   4. Content readiness — loading skeletons / spinners have cleared
 *
 * Phases 1–3 measure *interactivity* readiness. They cannot tell a settled
 * loading skeleton from settled real content — both are static, hydrated DOM.
 * A client-rendered page that fetches its data AFTER hydration (e.g. an Astro
 * `client:load` dashboard) passes 1–3 while still showing placeholders, so a
 * snapshot taken then captures the skeleton and reads as "perpetually loading /
 * broken" when the page is in fact fine, just photographed ~1s too early.
 * Phase 4 closes that gap by waiting for known loading indicators to disappear.
 */

import type { Page } from "playwright";

import { PageNotAnsweringError, withinReadLimit } from "./page-read-limit.js";

/**
 * How much longer than a phase's own wait its script may take to answer.
 * Each phase's script ends itself in time, but a page that is busy or
 * still navigating never runs it, and Playwright waits for it forever.
 */
const ANSWER_MARGIN_MS = 1000;

export interface StabilityOptions {
  /** Max time to wait for stability (ms). Default 8000. */
  timeout?: number;
  /** Skip network idle check. Default false. */
  skipNetwork?: boolean;
  /** Skip DOM mutation check. Default false. */
  skipDom?: boolean;
  /** Skip hydration check. Default false. */
  skipHydration?: boolean;
  /** Skip content-readiness (loading-skeleton clearance) check. Default false. */
  skipContentReady?: boolean;
  /**
   * Max time to wait for loading skeletons / spinners to clear (ms).
   * Independent of `timeout`: this phase is about *data* readiness, not
   * interactivity, and only pages that actually show a skeleton ever wait.
   * Default 8000.
   */
  contentReadyTimeout?: number;
}

/**
 * Wait for the page to reach a stable state suitable for interaction.
 *
 * Each phase has its own internal timeout so one slow phase doesn't block
 * the entire gate. The function never throws — it logs warnings and
 * continues, since partial stability is better than no gate at all.
 */
export async function waitForPageStable(
  page: Page,
  opts?: StabilityOptions,
): Promise<StabilityReport> {
  const timeout = opts?.timeout ?? 8000;
  const phaseTimeout = Math.floor(timeout / 3);
  const report: StabilityReport = {
    networkIdle: false,
    domStable: false,
    hydrated: false,
    contentReady: false,
    totalMs: 0,
  };
  const start = Date.now();
  // False once a phase's script went unanswered: the page will not answer
  // the next one either, so the remaining script phases are not run and
  // count as not ready.
  let answering = true;
  const unanswered = (err: unknown): boolean => {
    if (!(err instanceof PageNotAnsweringError)) return false;
    answering = false;
    return true;
  };

  // Phase 1: Network idle
  if (!opts?.skipNetwork) {
    try {
      await page.waitForLoadState("networkidle", { timeout: phaseTimeout });
      report.networkIdle = true;
    } catch {
      // Not fatal — page may have long-polling / SSE connections
    }
  }

  // Phase 2: DOM stable (no layout mutations for 300ms)
  if (!opts?.skipDom) {
    try {
      const settled = await withinReadLimit(page.evaluate((waitMs: number) => {
        return new Promise<boolean>((resolve) => {
          let timer: ReturnType<typeof setTimeout>;
          const deadline = setTimeout(() => {
            observer.disconnect();
            resolve(false);
          }, waitMs);

          const observer = new MutationObserver(() => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              observer.disconnect();
              clearTimeout(deadline);
              resolve(true);
            }, 300);
          });

          observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["class", "style", "hidden", "aria-hidden"],
          });

          // If no mutations fire within 300ms, we're already stable
          timer = setTimeout(() => {
            observer.disconnect();
            clearTimeout(deadline);
            resolve(true);
          }, 300);
        });
      }, phaseTimeout), "waiting for it to stop changing", phaseTimeout + ANSWER_MARGIN_MS);
      report.domStable = settled;
    } catch (err) {
      // Closed page/context, or a page that does not answer → genuinely
      // unstable. Other errors → assume stable to avoid blocking the step
      // on an unrelated evaluation failure.
      const msg = err instanceof Error ? err.message : "";
      report.domStable = !unanswered(err) && !msg.includes("has been closed") && !msg.includes("Target closed");
    }
  }

  // Phase 3: Framework hydration signals
  if (!opts?.skipHydration && answering) {
    try {
      report.hydrated = await withinReadLimit(page.evaluate(() => {
        // Next.js: __NEXT_DATA__ exists and hydration flag is set
        if ((window as any).__NEXT_DATA__) {
          const root = document.getElementById("__next");
          if (root && root.children.length > 0) return true;
        }

        // Astro: no data-astro-transition-persist elements still loading
        const astroTransitions = document.querySelectorAll(
          "[data-astro-transition-persist]",
        );
        if (astroTransitions.length > 0) return true;

        // Nuxt: __NUXT__ payload is loaded
        if ((window as any).__NUXT__) return true;

        // SvelteKit: data-sveltekit-hydrate attribute removed after hydration
        if (document.querySelector("[data-sveltekit-hydrate]") === null) {
          // Either SvelteKit is hydrated or it's not a SvelteKit app
          return true;
        }

        // Vue / generic SPA: app mount point has rendered children
        const app =
          document.getElementById("app") ??
          document.getElementById("root") ??
          document.getElementById("__nuxt");
        if (app && app.children.length > 0) return true;

        // Fallback: document.readyState is complete
        return document.readyState === "complete";
      }), "checking that its app has started", phaseTimeout + ANSWER_MARGIN_MS);
    } catch (err) {
      report.hydrated = !unanswered(err); // Assume hydrated if evaluation fails
    }
  }

  // Phase 4: Content readiness — wait for loading skeletons / spinners to clear.
  //
  // Zero-cost on pages without loading indicators (the common case): the in-page
  // check returns "ready" immediately when none are found. Only a page actually
  // showing a skeleton pays the wait, bounded by `contentReadyTimeout`.
  //
  // Signal tiers, tuned so the common cases are caught without false waits on
  // decorative animation:
  //   - STRONG (semantic): aria-busy / role=progressbar / data-loading — any one
  //     present means the app declares itself loading.
  //   - SPINNER: a spinning ring (animate-spin / *spinner*) is almost always a
  //     loading indicator — even a LONE one (a small card fetching data) counts.
  //   - SOFT (placeholder): animate-pulse / skeleton / shimmer / placeholder are
  //     used for both real skeleton screens AND decorative pulses (e.g. a "LIVE"
  //     dot), so only a CLUSTER (>=3) reads as a genuine loading screen.
  //
  // What is NOT a loading indicator, so a finished page does not wait out the
  // budget:
  //   - An element that is not rendered: a spinner kept hidden inside a submit
  //     button, a skeleton template behind `display: none`.
  //   - A form control: Tailwind's `placeholder:text-gray-400` and
  //     `placeholder-gray-400` style an input's placeholder text, and a
  //     number input may carry a `spinner` class.
  //   - A progress bar with `aria-valuenow`: a determinate bar ("60%
  //     complete") is a static display. ARIA marks an indeterminate one, the
  //     loading kind, by leaving the value out.
  //   - A SOFT match that holds text and does not animate: a finished image
  //     caption in a `.image-placeholder` box, a `.loading-times` table.
  //     A skeleton is empty, or pulses.
  if (!opts?.skipContentReady && answering) {
    const contentBudget = opts?.contentReadyTimeout ?? 8000;
    try {
      report.contentReady = await withinReadLimit(page.evaluate((maxMs: number) => {
        return new Promise<boolean>((resolve) => {
          const STRONG = '[aria-busy="true"],[data-loading="true"],[role="progressbar"]';
          const SPINNER = '.animate-spin,[class*="spinner" i]';
          const SOFT =
            '.animate-pulse,.shimmer,[class*="skeleton" i],[class*="loading" i],[class*="placeholder" i]';
          const FORM_CONTROL = "input,textarea,select,option";
          // This callback runs in the page and defines no named function:
          // under tsx, esbuild wraps an arrow function assigned straight to a
          // name in `__name(...)`, which does not exist in the page, and the
          // check would throw (and the catch below take the page as ready).
          // Helpers are arrow functions in an array literal, destructured
          // into names, which esbuild leaves alone.
          // tests/integration/page-checks-under-tsx.test.ts checks it.
          const [rendered, count, strong, notFormControl, placeholderLike, stillLoading] = [
            (el: Element): boolean => {
              const check = (el as Element & { checkVisibility?: (o: object) => boolean })
                .checkVisibility;
              if (typeof check === "function") {
                return check.call(el, {
                  checkOpacity: true,
                  checkVisibilityCSS: true,
                  opacityProperty: true,
                  visibilityProperty: true,
                });
              }
              if (el.getClientRects().length === 0) return false;
              const style = getComputedStyle(el);
              return style.visibility !== "hidden" && style.opacity !== "0";
            },
            (selector: string, keep: (el: Element) => boolean): number => {
              let n = 0;
              for (const el of Array.from(document.querySelectorAll(selector))) {
                if (keep(el) && rendered(el)) n++;
              }
              return n;
            },
            (el: Element): boolean =>
              !(el.getAttribute("role") === "progressbar" && el.hasAttribute("aria-valuenow")) ||
              el.getAttribute("aria-busy") === "true" ||
              el.getAttribute("data-loading") === "true",
            (el: Element): boolean => !el.matches(FORM_CONTROL),
            // A soft match stands in for content only while it has none (no
            // text in it), or while it animates: a pulse or a shimmer
            // running on it or on its ::before / ::after.
            (el: Element): boolean =>
              notFormControl(el) &&
              (!(el.textContent ?? "").trim() ||
                (typeof el.getAnimations === "function" &&
                  el
                    .getAnimations({ subtree: true })
                    .some((a) => a.playState === "running" && (a.effect as KeyframeEffect | null)?.target === el))),
            (): boolean => {
              try {
                if (count(STRONG, strong) > 0) return true;
                if (count(SPINNER, notFormControl) > 0) return true;
                return count(SOFT, placeholderLike) >= 3;
              } catch {
                return false;
              }
            },
          ] as const;
          // No loading indicators → already content-ready (zero cost).
          if (!stillLoading()) {
            resolve(true);
            return;
          }
          if (maxMs <= 0) {
            resolve(false);
            return;
          }
          const startedAt = Date.now();
          const iv = setInterval(() => {
            if (!stillLoading()) {
              clearInterval(iv);
              resolve(true);
            } else if (Date.now() - startedAt >= maxMs) {
              clearInterval(iv);
              resolve(false);
            }
          }, 150);
        });
      }, contentBudget), "waiting for its content to load", contentBudget + ANSWER_MARGIN_MS);
    } catch (err) {
      // Eval failure (CSP / closed context) → don't block the gate. A page
      // that does not answer has not shown its content.
      report.contentReady = !unanswered(err);
    }
  }

  report.totalMs = Date.now() - start;
  return report;
}

export interface StabilityReport {
  networkIdle: boolean;
  domStable: boolean;
  hydrated: boolean;
  /** True once loading skeletons/spinners cleared (or none were present).
   *  False if a skeleton was still showing when contentReadyTimeout elapsed. */
  contentReady: boolean;
  totalMs: number;
}
