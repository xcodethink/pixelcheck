/**
 * The operations of an `act` step that need more than one call to
 * Playwright: choosing from a list, uploading, dragging, going back.
 *
 * Each does what a visitor would, once, and fails with what to do next when
 * it cannot: a list without the asked option names the options it has, a
 * tab without an earlier page says so, an upload is refused before the page
 * is touched. None runs a script the caller gives, or goes by coordinates.
 */
import type { Locator, Page } from "playwright";

import { endsWithCall, orCancelled, settlesWithin } from "./call-scope.js";
import { clipText } from "./error-text.js";
import { withCause } from "./failed-load.js";
import { actOnFirstMatch, severalMatched } from "./first-match.js";
import { connectionTo } from "./page-connection.js";
import { PageNotAnsweringError, withinReadLimit } from "./page-read-limit.js";
import { checkUploads } from "./upload-guard.js";

/** An operation that failed with something to show besides its error. */
export class OperationError extends Error {
  constructor(
    message: string,
    readonly output?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "OperationError";
  }
}

/** Playwright's error, for the one of an operation's selectors it is about. */
export class SelectorError extends Error {
  constructor(
    readonly reason: unknown,
    readonly selector: string,
  ) {
    super(reason instanceof Error ? reason.message : String(reason), { cause: reason });
    this.name = "SelectorError";
  }
}

/** What an operation can tell of how it went, besides its output. */
export interface OperationFacts {
  /** How many elements each selector matched. */
  matched?: Array<number | undefined>;
  /** Set when an upload went through a button that asked for files. */
  chooser?: boolean;
}

/** What an operation adds to its step's `output`; nothing when it went as asked. */
export type OperationOutput = Record<string, unknown> | undefined;

const shown = (text: string, max = 60): string => clipText(JSON.stringify(text), max);

/** What is left of a step's time limit, for the next call to Playwright, where 0 would mean no limit. */
function timer(limitMs: number): () => number {
  const end = Date.now() + limitMs;
  return () => (limitMs === 0 ? 0 : Math.max(1, end - Date.now()));
}

// ── hover ───────────────────────────────────────────────────────────

/** How long a menu gets to open under the pointer. */
const HOVER_WAIT_MS = 300;

export async function hoverOver(page: Page, selector: string, limitMs: number, facts: OperationFacts = {}): Promise<OperationOutput> {
  const matched = await actOnFirstMatch(limitMs, (opts) => page.hover(selector, opts));
  facts.matched = [matched];
  await orCancelled(page.waitForTimeout(HOVER_WAIT_MS));
  return matched > 1 ? { matched, warning: severalMatched(matched, "hovered over") } : undefined;
}

// ── select ──────────────────────────────────────────────────────────

/** Which options to choose: by label, by value, or by place in the list. Exactly one of them. */
export interface OptionChoice {
  label?: string | string[];
  value?: string | string[];
  index?: number | number[];
}

/** How long an option may take to appear in a list that is there. */
const OPTION_WAIT_MS = 3_000;
/** How many options of a list are named. */
const OPTIONS_LISTED = 20;
const OPTION_MAX_CHARS = 80;

interface WantedOption {
  label?: string;
  value?: string;
  index?: number;
}

interface ListOption {
  label: string;
  value: string;
  disabled: boolean;
  selected: boolean;
}

const oneSpace = (text: string): string => text.replace(/\s+/g, " ").trim();

function wantedOptions({ label, value, index }: OptionChoice): WantedOption[] {
  const given = [label, value, index].filter((by) => by !== undefined);
  if (given.length !== 1) throw new OperationError("A select step needs one of label, value and index, to say which option to choose.");
  const wanted = [
    ...[label ?? []].flat().map((l) => ({ label: l })),
    ...[value ?? []].flat().map((v) => ({ value: v })),
    ...[index ?? []].flat().map((i) => ({ index: i })),
  ];
  if (wanted.length === 0) throw new OperationError("A select step needs at least one option to choose.");
  return wanted;
}

function isWanted(want: WantedOption, option: ListOption, at: number): boolean {
  if (want.label !== undefined) return oneSpace(option.label) === oneSpace(want.label);
  return want.value !== undefined ? option.value === want.value : at === want.index;
}

const nameOf = (want: WantedOption): string =>
  want.label !== undefined ? `the label ${shown(want.label)}` : want.value !== undefined ? `the value ${shown(want.value)}` : `the index ${want.index}`;

const labelOf = (option: ListOption): string => clipText(oneSpace(option.label), OPTION_MAX_CHARS) + (option.disabled ? " (disabled)" : "");

interface OptionList {
  multiple: boolean;
  options: ListOption[];
}

/** The list `field` is; the element's name when it is something else. */
async function readList(field: Locator, limitMs: number): Promise<OptionList | string> {
  return withinReadLimit(
    field.evaluate(
      (el) => {
        const target = el instanceof HTMLLabelElement && el.control ? el.control : el;
        if (!(target instanceof HTMLSelectElement)) return target.tagName.toLowerCase();
        return {
          multiple: target.multiple,
          options: Array.from(target.options).map((o) => ({
            label: o.label,
            value: o.value,
            disabled: o.disabled || (o.parentElement instanceof HTMLOptGroupElement && o.parentElement.disabled),
            selected: o.selected,
          })),
        };
      },
      undefined,
      { timeout: limitMs, ...endsWithCall() },
    ),
    "reading the list",
  );
}

/**
 * Choose options of a `<select>`. The list may get its options after it
 * appears, so a missing one is waited for, but not for the whole time
 * limit: a list that has its options and not this one will not get it.
 */
export async function selectOptions(page: Page, selector: string, choice: OptionChoice, limitMs: number, facts: OperationFacts = {}): Promise<OperationOutput> {
  const wanted = wantedOptions(choice);
  const left = timer(limitMs);
  const field = page.locator(selector).first();
  await field.waitFor({ state: "attached", timeout: left(), ...endsWithCall() });

  const until = Date.now() + (limitMs === 0 ? OPTION_WAIT_MS : Math.min(OPTION_WAIT_MS, limitMs));
  for (;;) {
    const list = await readList(field, left());
    if (typeof list === "string") {
      throw new OperationError(
        `${clipText(selector, 50)} is a <${list}>, not a <select> list. Open it with a click step, then click the option you want.`,
      );
    }
    if (wanted.length > 1 && !list.multiple) {
      throw new OperationError(`${clipText(selector, 50)} takes one option, and ${wanted.length} were given. Nothing was chosen.`);
    }
    const missing = wanted.find((want) => !list.options.some((o, i) => isWanted(want, o, i)));
    const off = wanted.find((want) => !list.options.some((o, i) => isWanted(want, o, i) && !o.disabled));
    if (!missing && !off) break;
    if (Date.now() >= until) {
      const options = list.options.slice(0, OPTIONS_LISTED).map(labelOf);
      const where = `The step's output has ${options.length < list.options.length ? `the first ${options.length} of its ${list.options.length} options` : "the options it has"}.`;
      throw new OperationError(
        missing
          ? `${clipText(selector, 50)} has no option with ${nameOf(missing)}. ${list.options.length === 0 ? "The list is empty." : where}`
          : `The option with ${nameOf(off!)} in ${clipText(selector, 50)} is disabled. Do what enables it first, or choose another. ${where}`,
        { options },
      );
    }
    await orCancelled(new Promise((resolve) => setTimeout(resolve, 100)));
  }

  // Held from before the choice: what a page that leaves on it has in the
  // same place afterwards is another list.
  const handle = await field.elementHandle({ timeout: left() }).catch(() => null);
  try {
    const matched = await actOnFirstMatch(left(), async (opts) => {
      const list = await readList(field, opts.timeout);
      // By place and value: Playwright compares labels as they are, white
      // space included. With both, a list whose order changed since it was
      // read gives no other option.
      const exact = wanted.map((want) => {
        const index = typeof list === "string" ? -1 : list.options.findIndex((o, i) => isWanted(want, o, i) && !o.disabled);
        return index === -1 || typeof list === "string" ? want : { index, value: list.options[index]!.value };
      });
      return page.selectOption(selector, exact, opts);
    });
    facts.matched = [matched];
    const now = await handle
      ?.evaluate((el) => {
        const target = el instanceof HTMLLabelElement && el.control ? el.control : el;
        return target.isConnected && target instanceof HTMLSelectElement
          ? Array.from(target.options).map((o) => ({ label: o.label, value: o.value, disabled: o.disabled, selected: o.selected }))
          : null;
      })
      .then((options) => options, () => null);
    const warnings = matched > 1 ? [severalMatched(matched, "changed")] : [];
    if (now && !wanted.every((want) => now.some((o, i) => o.selected && isWanted(want, o, i)))) {
      warnings.push("The page did not keep the choice: the list shows what is in `selected`.");
    }
    const output = {
      ...(now ? { selected: now.filter((o) => o.selected).slice(0, OPTIONS_LISTED).map((o) => clipText(oneSpace(o.label), OPTION_MAX_CHARS)) } : {}),
      ...(matched > 1 ? { matched } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join(" ") } : {}),
    };
    return Object.keys(output).length > 0 ? output : undefined;
  } finally {
    await handle?.dispose().catch(() => undefined);
  }
}

// ── upload ──────────────────────────────────────────────────────────

/** How long a click on an upload button gets to ask for a file. */
const CHOOSER_WAIT_MS = 5_000;

/** Put files of the project into a file field, or into what a button that asks for files opens. */
export async function uploadFiles(page: Page, selector: string, given: readonly string[], limitMs: number, facts: OperationFacts = {}): Promise<OperationOutput> {
  const files = checkUploads(given);
  const paths = files.map((f) => f.path);
  const left = timer(limitMs);
  const target = page.locator(selector).first();
  const tooMany = (): OperationError =>
    new OperationError(`${clipText(selector, 50)} takes one file, and ${files.length} were given. No file was sent to the page.`);

  await target.waitFor({ state: "attached", timeout: left(), ...endsWithCall() });
  // Not the field itself: a hidden one is behind most upload buttons.
  const field = await withinReadLimit(
    target.evaluate(
      (el) => {
        const input = el instanceof HTMLLabelElement && el.control ? el.control : el;
        return input instanceof HTMLInputElement && input.type === "file" ? { multiple: input.multiple } : null;
      },
      undefined,
      { timeout: left(), ...endsWithCall() },
    ),
    "looking at the upload field",
  );
  let matched: number;
  if (field) {
    if (files.length > 1 && !field.multiple) throw tooMany();
    matched = await actOnFirstMatch(left(), (opts) => page.setInputFiles(selector, paths, opts));
  } else {
    const wait = limitMs === 0 ? CHOOSER_WAIT_MS : Math.min(CHOOSER_WAIT_MS, left());
    const asking = page.waitForEvent("filechooser", { timeout: wait, ...endsWithCall() }).catch(() => null);
    matched = await actOnFirstMatch(left(), (opts) => page.click(selector, opts));
    const chooser = await asking;
    if (!chooser) {
      throw new OperationError(
        `${clipText(selector, 50)} is not a file field, and a click on it asked for no file, so nothing was uploaded. Name the <input type="file"> or the button that opens it.`,
      );
    }
    if (files.length > 1 && !chooser.isMultiple()) throw tooMany();
    await chooser.setFiles(paths, { timeout: left() });
    facts.chooser = true;
  }
  facts.matched = [matched];
  return {
    uploaded: files.map(({ name, bytes }) => ({ name, bytes })),
    ...(matched > 1 ? { matched, warning: severalMatched(matched, "used") } : {}),
  };
}

// ── drag ────────────────────────────────────────────────────────────

/** Moves of the pointer on the way: pages that follow it need more than its arrival. */
const DRAG_STEPS = 10;
const RELEASE_LIMIT_MS = 1_000;

/**
 * Drag one element onto another. Both are waited for first: Playwright
 * presses the button on the first before it looks for the second, and a
 * button that stays down spoils every step after it.
 */
export async function dragOnto(page: Page, from: string, to: string, limitMs: number, facts: OperationFacts = {}): Promise<OperationOutput> {
  const left = timer(limitMs);
  const counts: number[] = [];
  for (const selector of [from, to]) {
    const found = page.locator(selector);
    try {
      await found.first().waitFor({ state: "visible", timeout: left(), ...endsWithCall() });
    } catch (err) {
      throw new SelectorError(err, selector);
    }
    counts.push(await withinReadLimit(found.count(), "counting what the selector matches"));
  }
  try {
    await page.dragAndDrop(from, to, { timeout: left(), steps: DRAG_STEPS, ...endsWithCall() });
  } catch (err) {
    await settlesWithin(page.mouse.up(), RELEASE_LIMIT_MS);
    const dropping = err instanceof Error && /attempting move and up action/.test(err.message);
    throw new SelectorError(err, dropping ? to : from);
  }
  facts.matched = counts;
  const warning = [from, to]
    .map((selector, i) => (counts[i]! > 1 ? `${clipText(selector, 50)} matched ${counts[i]} elements; the first one was used.` : ""))
    .filter(Boolean)
    .join(" ");
  return warning ? { warning } : undefined;
}

// ── back ────────────────────────────────────────────────────────────

const NO_EARLIER_PAGE = "There is no earlier page to go back to in this tab. Open an address with a goto step instead.";

/** The address Back leads to; null when there is none, undefined when the browser does not tell. */
async function earlierAddress(page: Page): Promise<string | null | undefined> {
  try {
    const { currentIndex, entries } = await (await connectionTo(page)).send("Page.getNavigationHistory");
    const url = entries[currentIndex - 1]?.url;
    // A new tab begins empty.
    return url === undefined || url === "about:blank" ? null : url;
  } catch {
    return undefined;
  }
}

/** Go back one page. `before` is told the address first, when it is known. */
export async function goBack(page: Page, limitMs: number, before: (url: string) => void): Promise<void> {
  const address = await withinReadLimit(earlierAddress(page), "reading its history").catch((err: unknown) => {
    if (err instanceof PageNotAnsweringError) throw err;
    return undefined;
  });
  if (address === null) throw new OperationError(NO_EARLIER_PAGE);
  if (address !== undefined) before(address);
  const was = page.url();
  const left = timer(limitMs);
  const answer = await page.goBack({ waitUntil: "load", timeout: left(), ...endsWithCall() }).catch((err: unknown) => {
    throw withCause(err, page);
  });
  if (address !== undefined || answer !== null) return;
  // WebKit goes back to the empty page the tab began with.
  const passedTheFirst = page.url() === "about:blank" && was !== "about:blank";
  if (passedTheFirst) await page.goForward({ waitUntil: "load", timeout: left(), ...endsWithCall() });
  // Playwright gives no response either way for a page that did not load again.
  if (passedTheFirst || page.url() === was) throw new OperationError(NO_EARLIER_PAGE);
}
