/**
 * What the page is asked about one numbered element: whether a person could
 * see and use it, whether its field holds something, and where it is.
 *
 * A field's value never leaves the page through here. It is reported as
 * empty or filled, whatever the field: telling a card number from a town by
 * the field's name is a guess, and a wrong guess would show the number. An
 * accessible name can carry the value of another field, one inside the same
 * label ("Remind me in <input> days"), so those values are returned under
 * `embedded` for the caller to take out of the name, and go no further.
 */

import { redactText } from "../url-redaction.js";

/** Less opaque than this is not seen; the same limit as the page summary's. */
const MIN_OPACITY = 0.05;

/** Elements that can be used though no control role says so. */
export const PLAIN_CONTROLS =
  'details > summary:first-of-type, [contenteditable]:not([contenteditable="false" i]), [onclick]:not(html, body), [tabindex]:not([tabindex="-1"], html, body)';

export interface ElementFacts {
  /** Shown on the page, or reachable by scrolling, and not inert. */
  usable: boolean;
  /** Matches {@link PLAIN_CONTROLS}. */
  plain: boolean;
  field: "" | "empty" | "filled";
  testid: string;
  inShadow: boolean;
  /** The address of the document the element is in. */
  href: string;
  /** Its own text without what fields in it hold, for an element with no name. */
  text: string;
  /** The start of the text of the row, item or section it stands in. */
  near: string;
  /** Values of fields that may have become part of its name. */
  embedded: string[];
}

/**
 * Runs in the page, for one element. No named functions in it: under tsx,
 * esbuild wraps those in a helper the page does not have (see
 * `src/agent/dom-summary.ts`).
 */
export const elementFacts = (el: Element, arg: { plain: string; minOpacity: number }): ElementFacts => {
  const FIELD = "input, textarea, select, [contenteditable], [role='textbox']";
  const TICK = "input[type='checkbox' i], input[type='radio' i], input[type='file' i]";
  const NOT_TYPED = /^(submit|button|reset|image|checkbox|radio|range|color|hidden)$/;
  const [up, valueOf, textOf] = [
    // The element that lays this one out: out of a shadow root to its host.
    (a: Element): Element | null => a.assignedSlot ?? a.parentElement ?? ((a.getRootNode() as ShadowRoot).host as Element | undefined) ?? null,
    (f: Element): string => {
      const typed = f as HTMLInputElement;
      return f.matches("input, textarea, select") ? (typed.value ?? "") : (f.textContent ?? "");
    },
    (from: Element, most: number): string => {
      const parts: string[] = [];
      let length = 0;
      const walker = document.createTreeWalker(from, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n && length < most; n = walker.nextNode()) {
        const owner = n.parentElement;
        const words = (n.nodeValue ?? "").replace(/\s+/g, " ").trim();
        if (!words || !owner || owner.closest("script, style, noscript, template, textarea, select, [contenteditable], [role='textbox']")) continue;
        if (owner.checkVisibility?.({ checkVisibilityCSS: true }) === false) continue;
        parts.push(words);
        length += words.length + 1;
      }
      const all = parts.join(" ");
      // Not cut within a word: an address that holds a password is known by
      // the "@" after it. The caller cuts what it shows, when that is gone.
      return all.slice(0, most) + (/^\S{1,2000}/.exec(all.slice(most))?.[0] ?? "");
    },
  ] as const;

  let usable = el.closest("[inert]") === null;
  const tick = el.matches(TICK);
  // An element without a box of its own is judged by what it holds.
  let rect = el.getBoundingClientRect();
  if (getComputedStyle(el).display === "contents") {
    const range = document.createRange();
    range.selectNodeContents(el);
    rect = range.getBoundingClientRect();
  }
  if (rect.right + window.scrollX <= 0 || rect.bottom + window.scrollY <= 0) usable = false;
  // A transparent or clipped checkbox or file input is how pages draw their
  // own: it still works, and its state is worth reading.
  if (usable && !tick) {
    let { left, top, right, bottom } = rect;
    let alpha = 1;
    let escaped = false;
    let pinned = false;
    for (let a: Element | null = el; a; a = up(a)) {
      const s = getComputedStyle(a);
      if (s.display === "contents") continue;
      alpha *= parseFloat(s.opacity);
      const inset = /^inset\(\s*([\d.]+)%\s*\)$/.exec(s.clipPath);
      if (inset && Number(inset[1]) >= 50) usable = false;
      if (/^rect\(\s*(0(px)?[,\s]*){4}\)$/.test(s.clip) && /absolute|fixed/.test(s.position)) usable = false;
      if (a !== el && !escaped && a !== document.body && a !== document.documentElement) {
        const box = a.getBoundingClientRect();
        // In a scroller any part can be brought into view; then its own box counts.
        if (/hidden|clip/.test(s.overflowX)) [left, right] = [Math.max(left, box.left), Math.min(right, box.right)];
        else if (/auto|scroll/.test(s.overflowX)) [left, right] = [box.left, box.right];
        if (/hidden|clip/.test(s.overflowY)) [top, bottom] = [Math.max(top, box.top), Math.min(bottom, box.bottom)];
        else if (/auto|scroll/.test(s.overflowY)) [top, bottom] = [box.top, box.bottom];
      }
      if (/absolute|fixed/.test(s.position)) escaped = true;
      if (s.position === "fixed") pinned = true;
      // A transformed ancestor holds a fixed box, which then scrolls with it.
      else if (pinned && (s.transform !== "none" || s.filter !== "none")) pinned = false;
    }
    if (alpha < arg.minOpacity || right - left <= 1 || bottom - top <= 1) usable = false;
    if (pinned && (right <= 0 || bottom <= 0 || left >= window.innerWidth || top >= window.innerHeight)) usable = false;
  }

  let field: "" | "empty" | "filled" = "";
  if (el.matches(FIELD) && !(el.tagName === "INPUT" && NOT_TYPED.test((el as HTMLInputElement).type))) {
    field = valueOf(el).trim() === "" ? "empty" : "filled";
  }

  const root = el.getRootNode() as Document | ShadowRoot;
  const labelled = (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
  const namers = [
    el,
    ...Array.from((el as HTMLInputElement).labels ?? []),
    ...labelled.map((id) => root.getElementById(id)).filter((n): n is HTMLElement => n !== null),
  ];
  const embedded = namers
    .flatMap((n) => [n, ...Array.from(n.querySelectorAll(FIELD))])
    // What a field holds is not in its own name, and the value of a checkbox,
    // the word a form sends for it, "on" if none is given, is in none.
    .filter((f) => f.matches(FIELD) && !(f === el && f.matches("input, textarea, select")) && !(f.tagName === "INPUT" && /^(submit|button|reset|image|checkbox|radio|hidden)$/.test((f as HTMLInputElement).type)))
    .flatMap((f) => {
      const select = f.tagName === "SELECT" ? Array.from((f as HTMLSelectElement).selectedOptions).map((o) => o.text) : [];
      return [valueOf(f), ...select, f.getAttribute("aria-valuetext") ?? ""];
    })
    .filter((v) => v.trim() !== "");

  const holder = up(el)?.closest("tr, li, [role='row'], [role='listitem'], fieldset, article, [role='dialog'], dialog, form, section");
  return {
    usable,
    plain: el.matches(arg.plain),
    field,
    testid: el.getAttribute("data-testid") ?? "",
    inShadow: root !== el.ownerDocument,
    href: location.href,
    text: textOf(el, 120),
    near: holder ? textOf(holder, 60) : "",
    embedded,
  };
};

export const FACTS_ARG = { plain: PLAIN_CONTROLS, minOpacity: MIN_OPACITY };

/**
 * `name` without the values other fields put into it. Longest first, so a
 * value that holds another is taken out whole. One or two characters are
 * only taken out where they stand alone: an "S" is in every other word.
 */
export function withoutValues(name: string, values: readonly string[]): string {
  let out = name;
  const forms = values.map((v) => v.replace(/\s+/g, " ").trim()).filter(Boolean);
  for (const value of [...new Set(forms)].sort((a, b) => b.length - a.length)) {
    if (value.length > 2) out = out.split(value).join("…");
    else out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu"), "…");
  }
  return out;
}

/** Longest a control's name may be in a result. */
const NAME_MAX = 80;
/** The same for what one ticks. Its name is what one agrees to, often a sentence that ends with the price or how to cancel. */
const TICKED_NAME_MAX = 200;
const TICKED: ReadonlySet<string> = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);

/**
 * The name of a control as a result shows it, in the list of `refs` and in
 * the page summary: on one line, without the `values` other fields put into
 * it, without credentials, and not too long for a control of its `role`.
 */
export function shownName(name: string, values: readonly string[] = [], role = ""): string {
  const shown = redactText(withoutValues(name, values).replace(/\s+/g, " ").trim());
  const max = TICKED.has(role) ? TICKED_NAME_MAX : NAME_MAX;
  return shown.length > max ? `${shown.slice(0, max - 1)}…` : shown;
}
