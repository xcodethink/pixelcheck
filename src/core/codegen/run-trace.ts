/**
 * What an `act` call that is saved as a test notes while it runs, besides
 * its result: what the code of a step needs and the reply does not say.
 */
import type { BrowserContext, ElementHandle, Page } from "playwright";

import { FIELD_TERMS } from "../../agent/dom-summary.js";
import type { DialogReport } from "../dialogs.js";
import { withinReadLimit } from "../page-read-limit.js";
import type { SelectorStep } from "../primitives/act.js";
import type { FoundElement } from "../refs/target.js";
import type { HeadingFact, StepFacts } from "./playwright-test.js";
import type { FieldFacts } from "./redact-values.js";
import { numbersOpen, patternOf } from "./source-text.js";

/** How long a look at an element may wait for it. */
const LOOK_MS = 100;
/** How many headings of the last page are offered for the check at the end. */
const HEADINGS_OFFERED = 3;

/** A field's value, and whether that is a secret. Runs in the page. */
export interface ReadField {
  value: string | null;
  sensitive: boolean;
  editable: boolean;
  /** What the field is called: its attributes and its label. */
  names: string[];
}

/**
 * Read a field, in the page. Null when it is not in the document `root`
 * belongs to: a field of another document says nothing about a step.
 */
export function readFieldInPage(el: Element, arg: typeof FIELD_TERMS & { root: unknown }): ReadField | null {
  if (arg.root !== null && el.ownerDocument.documentElement !== arg.root) return null;
  const field = el as HTMLInputElement;
  const hasValue = typeof field.value === "string";
  const editable = !hasValue && (el as HTMLElement).isContentEditable;
  const value = hasValue ? field.value : editable ? ((el as HTMLElement).innerText ?? "") : null;
  // Names are read as in the page summary: see SAFE_FIELD_WORDS and FIELD_TERMS.
  const terms = new RegExp(arg.hint, "i");
  const safe = new RegExp(arg.safeWords, "gi");
  let label = "";
  for (const by of editable || el.matches(arg.labelled) ? [...Array.from(field.labels ?? []), ...(el.ariaLabelledByElements ?? [])] : []) {
    const end = label.length + arg.labelMax;
    const texts = document.createTreeWalker(by, NodeFilter.SHOW_TEXT);
    while (label.length < end && texts.nextNode()) {
      if (!texts.currentNode.parentElement?.closest(arg.notWords)) label += (texts.currentNode.nodeValue ?? "").replace(/\s+/g, " ");
    }
    label += " ";
  }
  const names = [...["name", "id", "autocomplete", "placeholder", "aria-label"].map((a) => el.getAttribute(a) ?? ""), label].filter((name) => name.trim() !== "");
  const sensitive =
    field.type === "password" ||
    el.hasAttribute(arg.secretMarker) ||
    names.some((name) => {
      const split = name.replace(/\s+/g, "_").replace(/([a-z])([A-Z])/g, "$1\n$2").replace(safe, "");
      return terms.test(split.replace(/\n/g, "_")) || terms.test(split.replace(/\n/g, ""));
    });
  return { value, sensitive, editable, names };
}

/** Notes what each step of a call did, one entry for each. */
export class RunTrace {
  readonly facts: StepFacts[] = [];
  /** Every tab seen, by number. */
  private readonly tabs = new Map<Page, number>();
  private readonly closed = new Set<Page>();

  constructor(
    page: Page,
    private readonly context: BrowserContext | null,
  ) {
    this.numberOf(page);
    for (const other of this.pages()) this.numberOf(other);
  }

  private pages(): Page[] {
    return typeof this.context?.pages === "function" ? this.context.pages() : [];
  }

  private numberOf(page: Page): number {
    const known = this.tabs.get(page);
    if (known !== undefined) return known;
    this.tabs.set(page, this.tabs.size);
    return this.tabs.size - 1;
  }

  /**
   * A step is about to run in `page`. What it returns is the step's to fill
   * in. `found` has its elements that were not named by a selector.
   */
  async before(step: SelectorStep, page: Page, found: ReadonlyArray<FoundElement | undefined> = []): Promise<StepFacts> {
    const facts: StepFacts = { tab: this.numberOf(page), opened: [], next: 0, ...(found.some(Boolean) ? { found } : {}) };
    this.facts.push(facts);
    if (step.type !== "press") return facts;
    if (step.selector !== undefined) await this.count(facts, page, step.selector);
    // One character is something typed: the digit of a code, perhaps.
    if ([...step.key].length === 1) facts.field = await lookAtField(page, step.selector);
    return facts;
  }

  /** The step is done, and the next one works in `next`. */
  async after(step: SelectorStep, facts: StepFacts, next: Page, dialogs: DialogReport | undefined): Promise<void> {
    const page = [...this.tabs].find(([, n]) => n === facts.tab)![0];
    if ((step.type === "wait_for" || step.type === "scroll") && step.selector !== undefined) await this.count(facts, page, step.selector);
    if (dialogs) facts.dialogs = dialogs.dialogs;
    for (const [tab, number] of this.tabs) {
      if (this.closed.has(tab) || !tab.isClosed?.()) continue;
      this.closed.add(tab);
      facts.closed = number;
    }
    facts.opened = this.pages().filter((p) => !this.tabs.has(p)).map((p) => this.numberOf(p));
    facts.next = this.numberOf(next);
  }

  private async count(facts: StepFacts, page: Page, selector: string): Promise<void> {
    const count = await withinReadLimit(page.locator(selector).count(), "counting what the selector matches", LOOK_MS * 10).catch(() => 0);
    // None: not there yet, or gone again. Then it is not known.
    if (count > 0) facts.matched = [count];
  }
}

/** The field a key goes to: what `selector` matches, or the one that has the focus. Undefined when none has. */
async function lookAtField(page: Page, selector: string | undefined): Promise<FieldFacts | undefined> {
  const unknown: FieldFacts = { sensitive: true, names: [] };
  const look = async (): Promise<FieldFacts | undefined> => {
    const found = (
      selector === undefined ? (await page.evaluateHandle(focusedElement)).asElement() : await page.locator(selector).first().elementHandle({ timeout: LOOK_MS })
    ) as ElementHandle<Element> | null;
    if (!found) return undefined;
    // In a frame the field is inside, where this does not look.
    if (await found.evaluate((el) => el instanceof HTMLIFrameElement)) return unknown;
    const read = await found.evaluate(readFieldInPage, { ...FIELD_TERMS, root: null });
    return read ? { sensitive: read.sensitive, names: read.names } : unknown;
  };
  return withinReadLimit(look(), "looking at a field").catch(() => unknown);
}

/** The element with the focus, also inside other elements' shadow roots; null when it is only the page. Runs in the page. */
function focusedElement(): Element | null {
  let at = document.activeElement;
  while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
  return at === document.body ? null : at;
}

/**
 * The headings of the last page that a test can find again: visible ones,
 * the `h1`s first, each looked up the way the test will. `headings` is the
 * page summary's list, `<tag>: <text>`. A number is left open unless it is
 * in one of `given`: the next order has another.
 */
export async function headingsToCheck(page: Page, headings: readonly string[], given: readonly string[]): Promise<HeadingFact[]> {
  if (typeof page.getByRole !== "function") return [];
  const main = headings.filter((h) => h.startsWith("h1:"));
  const facts: HeadingFact[] = [];
  for (const heading of [...main, ...headings.filter((h) => !main.includes(h))]) {
    if (facts.length === HEADINGS_OFFERED) break;
    // A long one is cut in the summary; its beginning is enough to find it.
    const name = heading.replace(/^\w+: /, "").replace(/…$/, "").trim();
    if (!/\p{L}/u.test(name)) continue;
    const fact = await findAgain(page, name, given).catch(() => undefined);
    if (fact) facts.push(fact);
  }
  return facts;
}

async function findAgain(page: Page, name: string, given: readonly string[]): Promise<HeadingFact | undefined> {
  const open = numbersOpen(name, given);
  const pattern = open === patternOf(name) ? undefined : open;
  const look = async (exact: boolean): Promise<{ count: number; visible: boolean }> => {
    const found = page.getByRole("heading", pattern === undefined ? { name, exact } : { name: new RegExp(pattern) });
    const count = await withinReadLimit(found.count(), "looking for its heading");
    return { count, visible: count > 0 && (await withinReadLimit(found.first().isVisible(), "looking for its heading")) };
  };
  const loose = await look(false);
  const base = { name, ...(pattern === undefined ? {} : { pattern }) };
  if (loose.count === 1) return loose.visible ? base : undefined;
  if (pattern !== undefined) return loose.visible ? { ...base, first: true } : undefined;
  const whole = await look(true);
  if (!whole.visible) return undefined;
  return { ...base, exact: true, ...(whole.count > 1 ? { first: true } : {}) };
}
