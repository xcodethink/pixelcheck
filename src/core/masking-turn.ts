/**
 * One masking pass at a time on a page.
 *
 * A masking pass replaces the values of sensitive fields, a screenshot is
 * taken, and the values are put back. A pass leaves alone the fields another
 * pass has masked, since their value is then the mask, and puts back only
 * its own. Two passes on one page at once would let the first put its values
 * back while the second was still taking its screenshot. So each pass, from
 * masking until its values are back, has the page to itself: the audit
 * recorder's screenshots and those the page tools take alike.
 */
import type { Page } from "playwright";

import { PAGE_READ_LIMIT_MS, withinReadLimit } from "./page-read-limit.js";

/** Per page, the pass that holds it, settled once its values are back. */
const held = new WeakMap<object, Promise<void>>();

const WAITING_FOR = "putting back the fields an earlier screenshot masked";

/**
 * Resolves once no masking pass holds `page`. Throws `PageNotAnsweringError`
 * when that takes longer than `limitMs`.
 */
export async function maskingSettled(page: Page, limitMs: number = PAGE_READ_LIMIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  for (let holder = held.get(page); holder; holder = held.get(page)) {
    await withinReadLimit(holder, WAITING_FOR, Math.max(0, deadline - Date.now()));
  }
}

/**
 * Waits until no masking pass holds `page`, then holds it. Call the returned
 * function once the pass's values are back (or the pass ended without
 * masking) to let the next one in. Throws `PageNotAnsweringError`, holding
 * nothing, when the wait takes longer than `limitMs`.
 */
export async function takeMaskingTurn(page: Page, limitMs: number = PAGE_READ_LIMIT_MS): Promise<() => void> {
  const deadline = Date.now() + limitMs;
  // Checked again after each wait, and held with nothing awaited in
  // between: two passes waiting for the same one do not both get the page.
  for (let holder = held.get(page); holder; holder = held.get(page)) {
    await withinReadLimit(holder, WAITING_FOR, Math.max(0, deadline - Date.now()));
  }
  let settle!: () => void;
  const mine = new Promise<void>((resolve) => (settle = resolve));
  held.set(page, mine);
  return () => {
    if (held.get(page) === mine) held.delete(page);
    settle();
  };
}
