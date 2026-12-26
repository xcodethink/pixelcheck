/**
 * A way to read a filled field that no mask stops: asking for it with a
 * selector. The code of many pages writes what is typed into the `value`
 * attribute, and `[value^="a"]` then matches or does not. One such question
 * for each character tells the password.
 */
import type { Page } from "playwright";

import { SECRET_FIELD_MARKER } from "../../agent/dom-summary.js";
import { PageNotAnsweringError, withinReadLimit } from "../page-read-limit.js";
import { VaultError } from "./errors.js";

/** The characters a CSS selector can write as a backslash and their number, as they are. */
const unescaped = (selector: string): string =>
  selector
    .replace(/\/\*.*?\*\//gs, "")
    .replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gis, (_, hex: string | undefined, char: string) => (hex !== undefined ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : char));

/** Whether what `selector` matches can depend on what is typed into a field. */
export function asksForValue(selector: string): boolean {
  const plain = unescaped(selector);
  if (/\[\s*(?:[^\s\]=|]*\|)?\s*value\s*[\]~|^$*!=]/i.test(plain)) return true;
  // An XPath can name an attribute in many ways.
  const xpath = /(?:^|>>)\s*(?:xpath=|\(*\/\/|\.\.)/i.test(selector);
  if (xpath && /@\s*\*|attribute\s*::|value/i.test(selector)) return true;
  // The properties a component was given, the text of its field among them.
  return /(?:^|>>)\s*_(?:react|vue)=/i.test(selector);
}

/** Whether a field in `page` was filled from the password store, and is still there. */
export async function holdsSecret(page: Page): Promise<boolean> {
  if (typeof page.frames !== "function") return false;
  const counts = await Promise.all(page.frames().map((frame) => withinReadLimit(frame.locator(`[${SECRET_FIELD_MARKER}]`).count(), "looking at its fields").catch((err: unknown) => (err instanceof PageNotAnsweringError ? 1 : 0))));
  return counts.some((count) => count > 0);
}

/** Refuse `selectors` when one of them asks what is in a field while `page` holds a password. */
export async function refuseReadingOut(page: Page, selectors: ReadonlyArray<string | undefined>): Promise<void> {
  if (!selectors.some((s) => s !== undefined && asksForValue(s)) || !(await holdsSecret(page))) return;
  throw new VaultError("A selector cannot ask for the value of a field while a password is filled in on the page.\nName the element another way, or go on to the next page first.");
}
