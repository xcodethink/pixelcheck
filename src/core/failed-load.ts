/**
 * What a tab could not open, and whether that is what the caller asked to
 * have simulated (`offline`, `mocks`, a persona's slow connection). The
 * browser shows a page of its own then, at an address of its own, and calls
 * the failure what it would call a real one: without this, a site is blamed
 * for a connection that PixelCheck cut.
 */
import type { BrowserContext, Page } from "playwright";

import { ERROR_DOCUMENT } from "./browser/browser-name.js";
import { blame } from "./error-text.js";
import { delayOf, simulatedFailure } from "./mocks.js";

interface FailedLoad {
  url: string;
  /** What the browser calls it, such as net::ERR_CONNECTION_REFUSED. */
  error: string;
  /** Why, when it was simulated. */
  simulated?: string;
}

const lastOf = new WeakMap<Page, FailedLoad>();
const watched = new WeakSet<BrowserContext>();

/** Remember, from now on, what each tab of `context` could not open last. */
export function watchFailedLoads(context: BrowserContext): void {
  if (watched.has(context)) return;
  watched.add(context);
  context.on?.("requestfailed", (request) => {
    try {
      const frame = request.frame();
      if (!request.isNavigationRequest() || frame.parentFrame()) return;
      lastOf.set(frame.page(), { url: request.url(), error: request.failure()?.errorText ?? "", simulated: simulatedFailure(context, request) });
    } catch {
      // A tab that is not there yet, or a service worker.
    }
  });
}

/** The address of `page`: the one that did not load when the browser shows its own page for it. */
export function addressOf(page: Pick<Page, "url">): string {
  const url = page.url();
  return ERROR_DOCUMENT.test(url) ? (lastOf.get(page as Page)?.url ?? url) : url;
}

/** What `page` could not open last. */
export const failedLoadOf = (page: Page): FailedLoad | undefined => lastOf.get(page);

/** `err`, which ended an attempt to open `url` in `page`, for `describeError` to say what of it was simulated. */
export function withCause(err: unknown, page: Page, url?: string): unknown {
  if (!(err instanceof Error) || !page.context) return err;
  const last = lastOf.get(page);
  if (/: Timeout \d+ms exceeded/.test(err.message)) blame(err, delayOf(page, url), url);
  else if (last?.error && err.message.includes(last.error)) blame(err, last.simulated, last.url);
  return err;
}
