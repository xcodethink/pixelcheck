/**
 * Numbers for the controls of a page, so that a caller can point at one
 * without writing a selector: `[e8] button "Pay"`.
 *
 * The numbers are Playwright's. Its accessibility snapshot for AI use gives
 * every element one, inside frames and open shadow roots too, and its
 * `aria-ref=` selector finds the element again. The snapshot itself is not
 * passed on: it holds what is typed into every field, and it lists elements
 * nobody can see. It is read here for number, role, name and state, each
 * control is looked at in the page (see `mask.ts`), and a list of our own is
 * written.
 *
 * A number is good until the next list is made or the page is left:
 * Playwright looks it up in its last snapshot of the document, and
 * {@link toldRef} says whether the last list had it.
 */

import type { BrowserContext, Frame, Page } from "playwright";

import { fenceUntrusted } from "../../agent/untrusted-content.js";
import { redactText } from "../url-redaction.js";
import { elementFacts, FACTS_ARG, PLAIN_CONTROLS, withoutValues, type ElementFacts } from "./mask.js";

/** Listed from the start of the page, and from its end: a dialog's buttons are often last. */
export const REFS_FIRST = 160;
export const REFS_LAST = 40;
/** Elements looked at. Each costs about 2 ms. */
const LOOKED_AT_MAX = 1_000;
const NAME_MAX = 80;
const NEAR_MAX = 40;
const TESTID_MAX = 60;

/** Roles of elements made to be used. */
const CONTROL_ROLES: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "textbox",
  "treeitem",
]);

/** One element of Playwright's snapshot. */
export interface SnapshotNode {
  ref: string;
  role: string;
  name: string;
  /** `checked`, `disabled`, `expanded`, ... with "" for one that is only named. */
  states: Map<string, string>;
  /** The nearest numbered elements it is in, outermost first. */
  within: SnapshotNode[];
}

/** One listed control. */
export interface PageRef {
  ref: string;
  role: string;
  name: string;
  /** The frame it is in, by its document's address; absent in the page itself. */
  frame?: string;
  line: string;
}

export interface PageRefs {
  /** Usable controls found. A lower bound when `more` is set. */
  total: number;
  /** The page has more elements than were looked at. */
  more: boolean;
  /** All of them, in page order. */
  refs: PageRef[];
  /** Origins of other sites whose frames hold some of them. */
  origins: string[];
}

/**
 * The numbered elements of a snapshot. Each is on a line of its own,
 *
 *     - button "Pay" [disabled] [ref=e8] [cursor=pointer]: …
 *
 * indented under what holds it. A name is a JSON string, so nothing a page
 * writes into one can pass for a number; a line YAML would misread is in
 * single quotes. Lines of text and properties (`- /url: …`) have no number.
 */
export function parseSnapshot(text: string): SnapshotNode[] {
  const out: SnapshotNode[] = [];
  const open: Array<{ depth: number; node: SnapshotNode }> = [];
  for (const raw of text.split("\n")) {
    const line = /^( *)- (.*)$/.exec(raw);
    if (!line) continue;
    const depth = line[1]!.length;
    let rest = line[2]!;
    const quoted = /^'((?:[^']|'')*)'/.exec(rest);
    if (quoted) rest = quoted[1]!.replace(/''/g, "'");
    const head = /^([a-z]+)(?: ("(?:[^"\\]|\\.)*"))?((?: \[[^\]"]*\])*)/i.exec(rest);
    if (!head) continue;
    const states = new Map<string, string>();
    for (const [, key, value] of head[3]!.matchAll(/\[([\w-]+)(?:=([^\]]*))?\]/g)) states.set(key!, value ?? "");
    const ref = states.get("ref");
    if (!ref) continue;
    let name = "";
    try {
      if (head[2]) name = JSON.parse(head[2]) as string;
    } catch {
      // Not JSON after all: the control is listed without its name.
    }
    while (open.length > 0 && open[open.length - 1]!.depth >= depth) open.pop();
    const node: SnapshotNode = { ref, role: head[1]!, name, states, within: open.map((o) => o.node) };
    out.push(node);
    open.push({ depth, node });
  }
  return out;
}

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const tidy = (s: string): string => s.replace(/\s+/g, " ").trim();

function stateWords(node: SnapshotNode, facts: ElementFacts): string[] {
  const has = (key: string): string | undefined => node.states.get(key);
  const checked = has("checked");
  const tickable = /^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(node.role);
  return [
    facts.field,
    checked === "mixed" ? "partly checked" : checked !== undefined ? "checked" : tickable ? "not checked" : "",
    has("pressed") !== undefined ? "pressed" : "",
    has("selected") !== undefined ? "selected" : "",
    has("expanded") !== undefined ? "expanded" : "",
    has("disabled") !== undefined ? "disabled" : "",
  ].filter(Boolean);
}

function hostOf(href: string): string {
  try {
    return new URL(href).host;
  } catch {
    return "";
  }
}

function originOf(href: string): string {
  try {
    const { origin } = new URL(href);
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

/** The controls the caller was told the numbers of, in the one tab they are of: each tab counts from 1. */
const lastTold = new WeakMap<BrowserContext, { page: Page; refs: Map<string, PageRef> }>();

/** The control `ref` stands for in the last list; undefined when that did not have it, or was of another tab. */
export function toldRef(page: Page, ref: string): PageRef | undefined {
  const last = lastTold.get(page.context());
  return last?.page === page ? last.refs.get(ref) : undefined;
}

/** What the last list of a page showed, to tell what has appeared since. */
interface Seen {
  /** When the page's document was opened. */
  document: number;
  refs: ReadonlySet<string>;
  /** How many controls there were of each role and name. */
  counts: ReadonlyMap<string, number>;
}
const lastSeen = new WeakMap<Page, Seen>();

const keyOf = (r: Pick<PageRef, "role" | "name" | "frame">): string => JSON.stringify([r.role, r.name, r.frame ?? ""]);

async function plainControlsIn(frames: readonly Frame[]): Promise<boolean> {
  // A frame that is just loading, or gone, has none worth waiting for.
  const counts = await Promise.all(frames.map((f) => f.locator(PLAIN_CONTROLS).count().catch(() => 0)));
  return counts.some((n) => n > 0);
}

/** Number the page's elements. */
export async function readNodes(page: Page): Promise<SnapshotNode[]> {
  const text = await page.ariaSnapshot({ mode: "ai" });
  const nodes = parseSnapshot(text);
  if (nodes.length === 0 && /^ *- /m.test(text)) {
    throw new Error("the installed Playwright does not number the elements of a page; PixelCheck needs a newer one for refs");
  }
  return nodes;
}

/** Those of `nodes` a person could see and use, in every frame around them too, with what the page says of each. */
export async function usableOf(page: Page, nodes: readonly SnapshotNode[]): Promise<Array<{ node: SnapshotNode; facts: ElementFacts }>> {
  const framesOf = (n: SnapshotNode): SnapshotNode[] => n.within.filter((w) => w.role === "iframe");
  const facts = new Map<string, ElementFacts>();
  await Promise.all(
    [...new Set([...nodes, ...nodes.flatMap(framesOf)])].map(async (n) => {
      // One that has gone since the snapshot is left out.
      const found = await page
        .locator(`aria-ref=${n.ref}`)
        .evaluate(elementFacts, FACTS_ARG, { timeout: 2_000 })
        .catch(() => null);
      if (found) facts.set(n.ref, found);
    }),
  );
  return nodes.flatMap((node) => {
    const own = facts.get(node.ref);
    return own?.usable === true && framesOf(node).every((f) => facts.get(f.ref)?.usable === true) ? [{ node, facts: own }] : [];
  });
}

/** A name as a result shows it: on one line, without what fields hold, and not too long. */
export function nameOf({ node, facts }: { node: SnapshotNode; facts: ElementFacts }): string {
  return clip(redactText(tidy(withoutValues(node.name || facts.text, facts.embedded))), NAME_MAX);
}

/**
 * Number the page's controls and list those a person could see and use.
 * Controls that were not there when the page was last listed are marked `*`,
 * as long as it is still the same document. With `remember: false` the list
 * is one by the way, in an error: the next one compares with the one before.
 */
export async function takeRefs(page: Page, { remember = true }: { remember?: boolean } = {}): Promise<PageRefs> {
  const nodes = await readNodes(page);

  // Beside the controls by role: what only a pointer cursor gives away, and
  // elements made usable by an attribute, looked for only when there are any.
  const plain = await plainControlsIn(page.frames());
  const isControl = (n: SnapshotNode): boolean => CONTROL_ROLES.has(n.role);
  const wanted = nodes.filter((n) => {
    if (isControl(n)) return true;
    if (n.role === "iframe" || n.within.some(isControl)) return false;
    return plain || (n.states.has("cursor") && !n.within.some((w) => w.states.has("cursor")));
  });
  const looked = wanted.length > LOOKED_AT_MAX ? [...wanted.slice(0, LOOKED_AT_MAX - 200), ...wanted.slice(-200)] : wanted;
  const usable = await usableOf(page, looked);

  const here = originOf(page.url());
  const holdsControl = new Set(usable.filter(({ node }) => isControl(node)).flatMap(({ node }) => node.within.map((w) => w.ref)));
  const kept = usable.filter(({ node: n, facts }) => isControl(n) || facts.plain || (n.states.has("cursor") && !holdsControl.has(n.ref)));

  const drafts = kept.map((element) => {
    const { node: n, facts: f } = element;
    const name = nameOf(element);
    // Not by the number: after a page change the page's own start with "f" too.
    const inFrame = n.within.some((w) => w.role === "iframe");
    return { n, f, name, role: isControl(n) ? n.role : f.field ? "textbox" : "clickable", frame: inFrame ? f.href : undefined };
  });

  const counts = new Map<string, number>();
  for (const d of drafts) counts.set(keyOf(d), (counts.get(keyOf(d)) ?? 0) + 1);
  const document = await page.evaluate(() => performance.timeOrigin).catch(() => 0);
  const before = lastSeen.get(page);
  const same = before !== undefined && before.document === document ? before : undefined;
  // A page that draws a control again gives it another number, not another
  // place on the page: as many as there were of one name are not new.
  const known = new Map(same?.counts);
  for (const d of drafts) if (same?.refs.has(d.n.ref)) known.set(keyOf(d), (known.get(keyOf(d)) ?? 0) - 1);

  const origins = new Set<string>();
  const refs = drafts.map(({ n, f, name, role, frame }): PageRef => {
    const key = keyOf({ role, name, frame });
    let fresh = false;
    if (same && !same.refs.has(n.ref)) {
      const left = known.get(key) ?? 0;
      fresh = left <= 0;
      known.set(key, left - 1);
    }
    const site = frame ? originOf(frame) : "";
    if (site && site !== here) origins.add(site);
    const words = stateWords(n, f);
    const near = clip(redactText(tidy(f.near)), NEAR_MAX);
    const line = [
      `${fresh ? "*" : ""}[${n.ref}] ${role}`,
      name ? JSON.stringify(name) : "(no name)",
      words.length > 0 ? `(${words.join(", ")})` : "",
      f.testid ? `testid=${/^[\w.:-]+$/.test(f.testid) && f.testid.length <= TESTID_MAX ? f.testid : JSON.stringify(clip(f.testid, TESTID_MAX))}` : "",
      // Two "Edit" buttons are told apart by the row they are in.
      (counts.get(key) ?? 0) > 1 && near && near !== name ? `near ${JSON.stringify(near)}` : "",
      f.inShadow ? "(in shadow DOM)" : "",
      frame ? (site && site !== here ? `(in frame ${hostOf(frame)})` : "(in frame)") : "",
    ]
      .filter(Boolean)
      .join(" ");
    return { ref: n.ref, role, name, ...(frame ? { frame } : {}), line };
  });

  if (remember) lastSeen.set(page, { document, refs: new Set(refs.map((r) => r.ref)), counts });
  tell(page, refs, remember);
  return { total: refs.length, more: looked.length < wanted.length, refs, origins: [...origins] };
}

function tell(page: Page, refs: readonly PageRef[], anew: boolean): void {
  const context = page.context();
  const last = lastTold.get(context);
  const before = !anew && last?.page === page ? last.refs : [];
  lastTold.set(context, { page, refs: new Map([...before, ...refs.map((r) => [r.ref, r] as const)]) });
}

/** The list as a result gives it: all of it, or its start and its end with a line for what is left out. */
export function refLines({ refs, total, more }: PageRefs): string {
  const lines = refs.map((r) => r.line);
  const notAll = more ? "\n(the page has more elements than were looked at; its middle is left out)" : "";
  if (total <= REFS_FIRST + REFS_LAST) return lines.join("\n") + notAll;
  const left = total - REFS_FIRST - REFS_LAST;
  return [...lines.slice(0, REFS_FIRST), `(${left} more here, listed in the file)`, ...lines.slice(-REFS_LAST)].join("\n") + notAll;
}

/** The whole list for a file, fenced: a model that opens it reads what the page wrote. */
export function refsFile({ refs }: PageRefs): string {
  return fenceUntrusted("Controls of the page", refs.map((r) => r.line).join("\n")).block.trimStart() + "\n";
}
