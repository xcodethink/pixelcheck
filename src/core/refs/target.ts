/**
 * The element a step of `act` works on, by one of three ways to say so: a
 * selector, the number `see` gave it (`ref`), or its role and name (`find`).
 *
 * The last two become a selector here, before the step begins, so that every
 * operation works on them as on any other. A number that stands for nothing
 * any more is told within a second, not after the step's time limit. A
 * description that fits several elements is refused with a list of them:
 * which one is meant is the caller's to say, not a guess of ours.
 */
import type { ElementHandle, Frame, Page } from "playwright";

import { orCancelled, throwIfCallCancelled } from "../call-scope.js";
import { objectCode, stringCode } from "../codegen/source-text.js";
import { clipText } from "../error-text.js";
import { withoutKnownSecrets } from "../known-secrets.js";
import { OperationError } from "../page-operations.js";
import { withinReadLimit } from "../page-read-limit.js";
import { redactText } from "../url-redaction.js";
import { elementFacts, FACTS_ARG, withoutValues } from "./mask.js";
import { nameOf, readNodes, takeRefs, toldRef, usableOf, type PageRef } from "./snapshot.js";

/** An element by what it is for a person: `{ role: "button", name: "Save" }`. */
export interface FindBy {
  /** Its ARIA role, such as button, link, textbox or checkbox. */
  role: string;
  /** Its accessible name, or a part of it; upper and lower case do not count. */
  name?: string;
}

type ByNumber = { ref: string; selector?: undefined; find?: undefined };
type ByFinding = { find: FindBy; selector?: undefined; ref?: undefined };

/** One of the three ways to name an element. */
export type ElementTarget = { selector: string; ref?: undefined; find?: undefined } | ByNumber | ByFinding;

/** The same, for a step that can do without. */
export interface PossibleTarget {
  selector?: string;
  ref?: string;
  find?: FindBy;
}

/** What a drag begins or ends on: a selector as it is, or one of the other two. */
export type DragEnd = string | ByNumber | ByFinding;

/** The `error_code` of a step whose number stands for no element of the page any more. */
export const REF_STALE = "ref_stale";

/** A step that could not begin, with the `error_code` of its result. */
export class TargetError extends OperationError {
  constructor(
    message: string,
    readonly code?: string,
    output?: Record<string, unknown>,
  ) {
    super(message, output);
    this.name = "TargetError";
  }
}

/** How long the page has to say whether a numbered element is still there. */
const STILL_THERE_MS = 1_000;
/** How long `find` waits for a fitting element when the step gives no time limit. */
export const FIND_WAIT_MS = 5_000;
/** The most elements a failed `find` lists. */
const LISTED_MAX = 10;
/** Fitting elements that are looked at. */
const FITTING_MAX = 200;

/** Refuse, before anything runs, a step that names its element in no way or in two. */
export function checkTargets(steps: ReadonlyArray<{ type: string }>, { inSession }: { inSession: boolean }): void {
  steps.forEach((step, i) => {
    const at = `steps[${i}]`;
    const s = step as { type: string; from?: unknown; to?: unknown };
    if (s.type === "drag") {
      for (const end of ["from", "to"] as const) checkTarget(typeof s[end] === "string" ? { selector: s[end] } : s[end], `${at}.${end}`, true, inSession);
    } else if (ON_ELEMENT.has(s.type)) {
      checkTarget(step, `${at} (${s.type})`, !NEEDS_NONE.has(s.type), inSession);
    }
  });
}

/** The step types that work on an element, and those of them that can do without one. */
const ON_ELEMENT: ReadonlySet<string> = new Set(["click", "fill", "fill_secret", "press", "hover", "select", "upload", "scroll"]);
const NEEDS_NONE: ReadonlySet<string> = new Set(["press", "scroll"]);

function checkTarget(given: unknown, what: string, needed: boolean, inSession: boolean): void {
  const { selector, ref, find } = (given ?? {}) as PossibleTarget;
  const ways = [selector, ref, find].filter((way) => way !== undefined).length;
  if (ways > 1) throw new TargetError(`${what} names its element in two ways. Give one of selector, ref and find.`);
  if (ways === 0 && needed) throw new TargetError(`${what} does not say which element: give one of selector, ref and find.`);
  if (ref !== undefined && !inSession) {
    throw new TargetError(`${what} has a ref, a number that only holds in a session: this call opens a page of its own. Name the element with find or selector, or use a session.`);
  }
}

/** An element as the page has it, for the record and for a saved test. */
export interface FoundElement {
  role: string;
  name: string;
  /** What finds it in a test, to put after `page.`; null when nothing does. Only when asked for. */
  code?: string | null;
}

export interface Located {
  /** For Playwright. */
  selector: string;
  /** How the step's result calls the element. */
  shown: string;
  /** Set when it was named by its number or by role and name. */
  found?: FoundElement;
}

export interface LocateOptions {
  /** The step's time limit; 0 is none. */
  limitMs: number;
  /** How long `find` may wait for its element; 0 is no limit. */
  findMs: number;
  /** Whether a step may work in a frame at this address. Without it, in any. */
  mayWorkIn?: (url: string) => boolean;
  /** Also find out how a saved test gets at the element. */
  forTest?: boolean;
  /** The caller can name an element by its number. */
  inSession?: boolean;
  /** The caller has no `output` for the list of controls that goes with an error. */
  withoutList?: boolean;
}

/** Turn what a step says about its element into a selector. Throws a {@link TargetError} when it stands for no one element. */
export async function locate(page: Page, target: ElementTarget, options: LocateOptions): Promise<Located> {
  if (target.selector !== undefined) {
    if (options.mayWorkIn) await keepToSites(page, target.selector, target.selector, options.limitMs, options.mayWorkIn);
    return { selector: target.selector, shown: target.selector };
  }
  const element = target.ref !== undefined ? await stillThere(page, target.ref) : await findOne(page, target.find, options);
  const { ref, role, name } = element;
  const selector = `aria-ref=${ref}`;
  const shown = target.ref !== undefined ? `[${ref}]` : inWords(target.find);
  if (options.mayWorkIn) await keepToSites(page, selector, shown, options.limitMs, options.mayWorkIn);
  return { selector, shown, found: { role, name, ...(options.forTest ? { code: await codeFor(page, ref) } : {}) } };
}

/** An element in words: `button "Save"`. */
export function inWords({ role, name }: FindBy): string {
  return name === undefined || name === "" ? role : `${role} ${JSON.stringify(clipText(name, 40))}`;
}

type Named = Pick<PageRef, "ref" | "role" | "name">;

// ── ref ─────────────────────────────────────────────────────────────

async function stillThere(page: Page, given: string): Promise<Named> {
  // As it is in the list, brackets and all, will do too.
  const ref = /^\*?\[?((?:f\d+)?e\d+)\]?$/.exec(given.trim())?.[1];
  if (ref === undefined) {
    throw new TargetError(`${clipText(JSON.stringify(given), 40)} is not the number of a control. Give what is in the brackets in \`refs.list\`, such as e8.`);
  }
  const told = toldRef(page, ref);
  const count = async (): Promise<number> => {
    try {
      return await page.locator(`aria-ref=${ref}`).count();
    } catch {
      // How Playwright tells that the frame the number is of has gone.
      return 0;
    }
  };
  if (told && (await withinReadLimit(count(), "looking for a numbered control", STILL_THERE_MS)) > 0) return told;
  throw new TargetError(
    `[${ref}] is not on this page now: it was removed or drawn again, or another page is open. Nothing was done. Call see with refs: true for new numbers.`,
    REF_STALE,
  );
}

// ── find ────────────────────────────────────────────────────────────

const oneSpace = (text: string): string => text.replace(/\s+/g, " ").trim();
const folded = (text: string): string => oneSpace(text).toLowerCase();

/** Whether `name` has `wanted` in it. An "…", which a list puts for what it leaves out, stands for anything. */
function holds(name: string, wanted: string): boolean {
  let from = 0;
  return folded(wanted)
    .split("…")
    .every((part) => {
      const at = folded(name).indexOf(part.trim(), from);
      from = at + part.trim().length;
      return at !== -1;
    });
}

/** The one visible element that fits. Waits for it, but not when several fit: more time makes no fewer. */
async function findOne(page: Page, by: FindBy, { findMs: limitMs, inSession, withoutList }: LocateOptions): Promise<Named> {
  const end = limitMs === 0 ? Infinity : Date.now() + limitMs;
  for (let wait = 100; ; wait = Math.min(wait * 2, 1_000)) {
    throwIfCallCancelled();
    const { usable, hidden } = await withinReadLimit(fitting(page, by), "looking for an element by its role");
    if (usable.length === 1) return usable[0]!;
    if (usable.length > 1) {
      const refs = new Set(usable.map((n) => n.ref));
      const controls = withoutList ? [] : await listed(page, (all) => all.filter((r) => refs.has(r.ref)));
      const few = controls.length < usable.length ? `${controls.length} of them` : "them";
      throw new TargetError(
        `${usable.length} elements are a ${inWords(by)}, so nothing was done.${controls.length > 0 ? ` \`output.controls\` lists ${few}.` : ""} Give ${inSession ? "the ref of one, " : ""}a name that fits only one, or a selector.`,
        undefined,
        controls.length > 0 ? { controls } : undefined,
      );
    }
    if (Date.now() + wait > end) {
      const controls = hidden || withoutList ? [] : await listed(page, (all) => closest(all, by));
      throw new TargetError(
        hidden
          ? `The ${inWords(by)} is on the page but cannot be seen. Open the part of the page that shows it, then retry.`
          : `No ${inWords(by)} came up on the page within ${limitMs / 1_000} s.${controls.length > 0 ? " `output.controls` lists the closest ones." : ""}`,
        undefined,
        controls.length > 0 ? { controls } : undefined,
      );
    }
    await orCancelled(new Promise((resolve) => setTimeout(resolve, wait)));
  }
}

/** The roles only a list gives: to an element that is used with the pointer, and to an editable one, though the page does not say what they are. */
const LISTED_ROLES: ReadonlySet<string> = new Set(["clickable", "textbox"]);

async function fitting(page: Page, by: FindBy): Promise<{ usable: Named[]; hidden: boolean }> {
  const role = by.role.trim().toLowerCase();
  const wanted = by.name ?? "";
  // The name of a table row can hold a password typed into it: whether a guess fits must not tell.
  const nodes = (await readNodes(page)).filter((n) => n.role === role && holds(withoutKnownSecrets(n.name), wanted)).slice(0, FITTING_MAX);
  const usable: Named[] = (await usableOf(page, nodes)).map((element) => ({ ref: element.node.ref, role, name: nameOf(element) }));
  if (LISTED_ROLES.has(role)) {
    const { refs } = await takeRefs(page, { remember: false });
    usable.push(...refs.filter((r) => r.role === role && holds(r.name, wanted) && !usable.some((u) => u.ref === r.ref)));
  }
  // "Save" is that one, and not "Save as draft".
  const whole = by.name === undefined ? [] : usable.filter((n) => folded(n.name) === folded(wanted));
  return { usable: whole.length > 0 ? whole : usable, hidden: nodes.length > 0 };
}

/** Lines of the list of controls, for an error. */
async function listed(page: Page, pick: (all: readonly PageRef[]) => readonly PageRef[]): Promise<string[]> {
  const { refs } = await withinReadLimit(takeRefs(page, { remember: false }), "listing its controls").catch(() => ({ refs: [] }));
  return pick(refs)
    .slice(0, LISTED_MAX)
    .map((r) => r.line);
}

/** Those whose name or role is like what was asked for, the closest first. */
function closest(all: readonly PageRef[], { role, name = "" }: FindBy): PageRef[] {
  const pairs = pairsOf(folded(name));
  return all
    .map((r) => ({ r, like: likeness(pairs, pairsOf(folded(r.name))) + (r.role === role.trim().toLowerCase() ? 0.4 : 0) }))
    .filter(({ like }) => like >= 0.4)
    .sort((a, b) => b.like - a.like)
    .map(({ r }) => r);
}

/** Every two letters that follow each other. */
const pairsOf = (text: string): Set<string> => new Set(Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2)));

/** From 0 for two texts without a pair of letters in common to 1. */
function likeness(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  return (2 * [...a].filter((pair) => b.has(pair)).length) / (a.size + b.size);
}

// ── frames of other sites ───────────────────────────────────────────

/** Refuse an element in a frame of a site the session does not go to, and such a frame itself: it may be looked at, and not used. */
async function keepToSites(page: Page, selector: string, shown: string, limitMs: number, mayWorkIn: (url: string) => boolean): Promise<void> {
  const element = await page.locator(selector).first().elementHandle({ timeout: limitMs });
  try {
    // A click on a frame is one on what is in it.
    refuseOutside((await element?.contentFrame()) ?? (await element?.ownerFrame()), clipText(shown, 50), mayWorkIn);
  } finally {
    await element?.dispose().catch(() => undefined);
  }
}

/** The same for a key that goes to whatever has the focus. */
export async function keepKeyToSites(page: Page, mayWorkIn: (url: string) => boolean): Promise<void> {
  const focused = async (): Promise<Frame> => {
    for (let frame = page.mainFrame(); ; ) {
      const handle = await frame.evaluateHandle(() => {
        let at = document.activeElement;
        while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement;
        return at;
      });
      const inside = await handle.asElement()?.contentFrame();
      await handle.dispose().catch(() => undefined);
      if (!inside) return frame;
      frame = inside;
    }
  };
  refuseOutside(await withinReadLimit(focused(), "looking for what has the focus"), "What has the focus", mayWorkIn);
}

function refuseOutside(innermost: Frame | null | undefined, shown: string, mayWorkIn: (url: string) => boolean): void {
  for (let frame = innermost; frame?.parentFrame(); frame = frame.parentFrame()) {
    const url = frame.url();
    // A frame that has loaded nothing yet is the page's own.
    if (url === "" || mayWorkIn(url)) continue;
    const site = URL.canParse(url) ? new URL(url).host : url;
    throw new TargetError(
      `${shown} is in a frame of ${clipText(site, 60)}, which is not one of the session's \`sites\`: it can be looked at, not used.\nNothing was done. To use it, open a session with that site in \`sites\`.`,
    );
  }
}

// ── a checkbox and its label ────────────────────────────────────────

/** The label of a checkbox, and where on it a click ticks the box: from its top left corner. */
export interface LabelPoint {
  label: ElementHandle<HTMLElement>;
  position: { x: number; y: number };
}

/**
 * Where a person clicks for a checkbox or radio button that a click cannot
 * reach. Pages that draw their own hide the real one, under its label or
 * beside it, and the label is what is clicked. Undefined when the box itself
 * can be, or when its label cannot either.
 */
export async function labelToClick(page: Page, selector: string): Promise<LabelPoint | undefined> {
  const look = async (): Promise<LabelPoint | undefined> => {
    const found = await page
      .locator(selector)
      .first()
      .evaluateHandle((el) => {
        if (!(el instanceof HTMLInputElement) || !/^(checkbox|radio)$/.test(el.type)) return null;
        const root = el.getRootNode() as Document | ShadowRoot;
        // No named function here, as in `elementFacts`.
        const [at] = [(r: DOMRect): Element | null => root.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)];
        el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        if (at(el.getBoundingClientRect()) === el) return null;
        for (const label of Array.from(el.labels ?? [])) {
          label.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
          const range = document.createRange();
          const places = [label.getBoundingClientRect()];
          const walker = document.createTreeWalker(label);
          for (let n = walker.nextNode(); n && places.length < 50; n = walker.nextNode()) {
            range.selectNode(n);
            places.push(...Array.from(range.getClientRects()));
          }
          const place = places.find((r) => {
            const hit = r.width > 0 && r.height > 0 ? at(r) : null;
            // A link in the label opens its page, and ticks nothing.
            return hit !== null && label.contains(hit) && !hit.closest("a[href], button, input, select, textarea");
          });
          if (!place) continue;
          const box = label.getBoundingClientRect();
          return { label, x: place.left + place.width / 2 - box.left - label.clientLeft, y: place.top + place.height / 2 - box.top - label.clientTop };
        }
        return null;
      });
    try {
      const position = await found.evaluate((f) => f && { x: f.x, y: f.y });
      const label = position && (await found.getProperty("label")).asElement();
      return label ? { label: label as ElementHandle<HTMLElement>, position } : undefined;
    } finally {
      await found.dispose().catch(() => undefined);
    }
  };
  return withinReadLimit(look(), "looking at a checkbox", STILL_THERE_MS).catch(() => undefined);
}

// ── test code ───────────────────────────────────────────────────────

/** How a test finds the element again: by role and name when they tell it from all others, or as Playwright's own recorder would. */
async function codeFor(page: Page, ref: string): Promise<string | null> {
  const read = async (): Promise<string | null> => {
    const element = page.locator(`aria-ref=${ref}`);
    const node = (await readNodes(page)).find((n) => n.ref === ref);
    if (!node) return null;
    const { embedded } = await element.evaluate(elementFacts, FACTS_ARG);
    // Its name has in it what someone typed into a field.
    if (oneSpace(withoutValues(node.name, embedded)) !== oneSpace(node.name)) return null;
    // In a frame, the one a count finds in the page may be another.
    if (node.name !== "" && node.role !== "generic" && (await element.evaluate(() => window === window.top))) {
      const role = node.role as Parameters<Page["getByRole"]>[0];
      for (const exact of [false, true]) {
        if ((await page.getByRole(role, { name: node.name, exact }).count()) !== 1) continue;
        return `getByRole(${stringCode(node.role)}, ${objectCode([["name", stringCode(node.name)], ...(exact ? [["exact", "true"] as const] : [])])})`;
      }
    }
    return (await element.normalize()).toString();
  };
  const code = await withinReadLimit(read(), "looking at a control for the test").catch(() => null);
  // A key a page shows on a button must not get into a file.
  return code !== null && redactText(code) === code ? code : null;
}
