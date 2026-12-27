/**
 * A way to read a filled field that no mask stops: asking for it with a
 * selector. The code of many pages writes what is typed into the `value`
 * attribute, and `[value^="a"]` then matches or does not. One such question
 * for each character tells the password.
 *
 * The accessible name of an element can hold it too, when the field is a part
 * of what names it: a table row, or a checkbox with the field in its label.
 */
import type { Page } from "playwright";

import { SECRET_FIELD_MARKER } from "../../agent/dom-summary.js";
import { withoutKnownSecrets } from "../known-secrets.js";
import { PageNotAnsweringError, withinReadLimit } from "../page-read-limit.js";
import { readNodes } from "../refs/snapshot.js";
import { VaultError } from "./errors.js";

/** `selector` without its CSS comments. One that never ends stays. */
function withoutComments(selector: string): string {
  let kept = "";
  let from = 0;
  for (;;) {
    const start = selector.indexOf("/*", from);
    const end = start === -1 ? -1 : selector.indexOf("*/", start + 2);
    if (end === -1) return kept + selector.slice(from);
    kept += selector.slice(from, start);
    from = end + 2;
  }
}

/** The characters a CSS selector can write as a backslash and their number, as they are. */
const unescaped = (selector: string): string =>
  withoutComments(selector).replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gis, (_, hex: string | undefined, char: string) => (hex !== undefined ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : char));

/** Whether what `selector` matches can depend on what is typed into a field. */
export function asksForValue(selector: string): boolean {
  const plain = unescaped(selector);
  if (/\[\s*(?:[^\s[\]=|]*\|\s*)?value\s*[\]~|^$*!=]/i.test(plain)) return true;
  // An XPath can name an attribute in many ways.
  const xpath = /(?:^|>>)\s*(?:xpath=|\(*\/\/|\.\.)/i.test(selector);
  if (xpath && /@\s*\*|attribute\s*::|value/i.test(selector)) return true;
  // The properties a component was given, the text of its field among them.
  return /(?:^|>>)\s*_(?:react|vue)=/i.test(selector);
}

/** Whether what `selector` matches depends on an accessible name: `role=row[name*="a"]`. */
export const asksForName = (selector: string): boolean => /\brole=[\w-]*\s*(?:\[[^\]]*\]\s*)*\[\s*name\b/i.test(selector);

/** Whether an element's name in `page` has a password in it. When the page does not say, it may. */
async function namedBySecret(page: Page): Promise<boolean> {
  const nodes = await withinReadLimit(readNodes(page), "reading the names of its elements").catch(() => undefined);
  return nodes?.some(({ name }) => withoutKnownSecrets(name) !== name) ?? true;
}

/** Whether a field in `page` was filled from the password store, and is still there. */
export async function holdsSecret(page: Page): Promise<boolean> {
  if (typeof page.frames !== "function") return false;
  const counts = await Promise.all(page.frames().map((frame) => withinReadLimit(frame.locator(`[${SECRET_FIELD_MARKER}]`).count(), "looking at its fields").catch((err: unknown) => (err instanceof PageNotAnsweringError ? 1 : 0))));
  return counts.some((count) => count > 0);
}

/** Refuse `selectors` when one of them asks what is in a field while `page` holds a password. */
export async function refuseReadingOut(page: Page, selectors: ReadonlyArray<string | undefined>): Promise<void> {
  const given = selectors.filter((s) => s !== undefined);
  const byValue = given.some(asksForValue);
  if (!(byValue || given.some(asksForName)) || !(await holdsSecret(page))) return;
  if (!byValue && !(await namedBySecret(page))) return;
  throw new VaultError("A selector cannot ask for the value of a field while a password is filled in on the page.\nName the element another way, or go on to the next page first.");
}
