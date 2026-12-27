/**
 * A page whose loading was given up, and which stays where it was: it went
 * elsewhere before it had loaded, and there was a file to download, an
 * answer without content, or an address PixelCheck keeps it from; or its
 * connection was lost on the way.
 *
 * Such a page can be read and used. But its load events never come, and two
 * things that browsers do when a page has loaded they never do for it. A
 * screenshot would wait for them until its time is up:
 *
 * - WebKit does not say that the page's fonts are ready.
 * - Chromium draws nothing of a page that ended before its <body>.
 */
import type { JSHandle, Page } from "playwright";

import { browserNameOf } from "./browser/browser-name.js";
import { PageNotAnsweringError, withinReadLimit } from "./page-read-limit.js";

type ReadablePage = Partial<Pick<Page, "evaluateHandle" | "context">>;

/** The document of each page whose loading was given up: it answers only as long as the page has it. */
const unfinished = new WeakMap<object, Promise<JSHandle<Document>>>();

/** How long each thing such a page is asked here is waited for. A busy page may answer it later. */
const ANSWER_LIMIT_MS = 1_000;

/**
 * Remember that the document `page` has now will not finish loading, and
 * have the browser draw it. Never rejects.
 */
export async function leaveUnfinished(page: ReadablePage): Promise<void> {
  if (typeof page.evaluateHandle !== "function") return;
  const left = page.evaluateHandle(() => {
    const root = document.documentElement;
    if (root && !document.body && document.contentType === "text/html") {
      // Chromium draws a page once nothing holds it up any more, and looks
      // again when that changes. This link holds the page up until it is
      // taken away; it loads nothing, so no policy of the page forbids it.
      const link = document.createElement("link");
      link.setAttribute("blocking", "render");
      link.rel = "expect";
      link.href = "#body";
      (document.head ?? root).append(link);
      root.append(document.createElement("body"));
      link.remove();
    }
    return document;
  });
  unfinished.set(page, left);
  await withinReadLimit(left, "having it drawn", ANSWER_LIMIT_MS).catch(() => undefined);
}

/**
 * Whether the document `page` has now is one whose loading was given up. One
 * that is too busy to say so still is. Never rejects.
 */
export async function isUnfinished(page: ReadablePage): Promise<boolean> {
  const left = unfinished.get(page);
  if (!left) return false;
  const answers = left.then((document) => document.evaluate(() => true));
  return withinReadLimit(answers, "asking which document it has", ANSWER_LIMIT_MS).catch((err: unknown) => err instanceof PageNotAnsweringError);
}

/**
 * What `capture` returns, a screenshot that does not wait for the fonts of a
 * page of which WebKit never says that they are ready. An element named
 * `fonts` is what `document.fonts` is while it is there, so there is nothing
 * to wait for. It stands in the head, where nothing is shown and where a
 * change is not taken for one of the page's content.
 */
export async function withoutFontWait<T>(page: ReadablePage, capture: () => Promise<T>): Promise<T> {
  if (browserNameOf(page) !== "webkit" || typeof page.evaluateHandle !== "function" || !(await isUnfinished(page))) return capture();
  const adding = page.evaluateHandle(() => {
    const form = document.createElement("form");
    form.name = "fonts";
    (document.head ?? document.documentElement).append(form);
    return form;
  });
  // A busy page does what it is asked in order: this first, then the screenshot.
  await withinReadLimit(adding, "readying it for a screenshot", ANSWER_LIMIT_MS).catch(() => undefined);
  try {
    return await capture();
  } finally {
    const removing = adding.then(async (form) => {
      await form.evaluate((el) => el.remove());
      await form.dispose();
    });
    await withinReadLimit(removing, "putting it back after a screenshot", ANSWER_LIMIT_MS).catch(() => undefined);
  }
}
