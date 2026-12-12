/**
 * DOM Summary Extractor — Compact page representation for LLM context.
 *
 * Extracts interactive elements, headings and visible text into a compact
 * string suitable for planner/navigator LLM calls, and for the `dom` section
 * of the `see`, `act` and `extract` results.
 *
 * The page side (`page.evaluate`) only collects: which text is visible, which
 * controls can be used, and their raw attributes. Everything that decides
 * what the model reads — quoting, URL redaction, truncation notes — happens
 * here in Node, where it can be tested and where the redaction rules live
 * (`src/core/url-redaction.ts`; code that runs in the page cannot import it).
 */

import type { Page } from "playwright";
import { redactUrl } from "../core/url-redaction.js";

export interface DomSummary {
  /** Current page URL */
  url: string;
  /** Page title */
  title: string;
  /**
   * The full summary: `[Headings]`, `[Interactive Elements]` and
   * `[Visible Text]` sections.
   */
  elements: string;
  /**
   * `[Headings]` and `[Interactive Elements]` only — the page's structure
   * without its text. The `see`, `act` and `extract` results return this as
   * `dom.summary`, with the text separately in `dom.text_excerpt`.
   */
  outline: string;
  /**
   * Visible, usable interactive elements on the page. The list shows the
   * first `maxElements` of them and its header says when there are more.
   */
  totalInteractive: number;
  /**
   * Visible text, one block per line (a table row is one line, cells
   * separated by ` | `). Ends with a `(truncated: …)` line when text was cut.
   */
  textContent: string;
}

/** Longest a single line of visible text may be before it is cut. */
const LINE_MAX = 200;
/** Longest a heading may be before it is cut. */
const HEADING_MAX = 120;
/** Most headings listed. */
const HEADINGS_MAX = 20;
/** Longest a link address may be in the summary before it is cut. */
const HREF_MAX = 300;
/**
 * Text nodes examined before the page is treated as too large to measure in
 * full. Past it, the reported total is a lower bound.
 */
const TEXT_NODE_CAP = 20_000;
/**
 * Text set smaller than this (CSS px) cannot be read and counts as hidden.
 * Ordinary small print is 8px and up.
 */
const MIN_FONT_PX = 4;
/**
 * Text whose contrast with what is behind it (WCAG ratio, 1 = identical
 * colours) is below this counts as hidden. Light grey #c8c8c8 on white is
 * 1.67 and still readable, so it stays in.
 */
const MIN_CONTRAST = 1.2;
/**
 * Elements scanned for something painted under near-invisible text. On a
 * larger page that text is kept rather than judged.
 */
const PAINTER_SCAN_CAP = 20_000;

/** A control as collected in the page, before formatting. */
interface RawControl {
  tag: string;
  id: string;
  type: string;
  role: string;
  ariaLabel: string;
  placeholder: string;
  /** The `href` attribute as written, for links. */
  href: string;
  /** The `href` resolved against the document. */
  absHref: string;
  text: string;
  /** Already masked in the page when the field is sensitive. */
  value: string;
  disabled: boolean;
}

interface RawSummary {
  title: string;
  headings: string[];
  headingsTotal: number;
  interactive: RawControl[];
  totalInteractive: number;
  lines: string[];
  textShown: number;
  textTotal: number;
  textCapped: boolean;
}

/**
 * Extract a compact DOM summary optimized for LLM context windows.
 * Includes interactive elements, headings, and visible text.
 *
 * @param maxElements Maximum interactive elements to include (default 50)
 * @param maxTextLength Maximum characters of visible text (default 500)
 */
export async function extractDomSummary(
  page: Page,
  maxElements = 50,
  maxTextLength = 500,
): Promise<DomSummary> {
  const url = page.url();

  // Everything inside this callback runs in the page. It defines no named
  // functions: esbuild wraps those in `__name(...)`, which does not exist in
  // the page, and the whole evaluate would throw. Loops stand in for helpers.
  const raw: RawSummary | null = await page
    .evaluate(
      ({ maxEl, maxText, lineMax, headingMax, headingsMax, nodeCap, minFontPx, minContrast, painterCap }) => {
        const root = document.body;
        const SKIP = "script,style,noscript,template,textarea,select,datalist,svg title,svg desc";

        // ── 1. Text nodes, in document order ──────────────────────
        // A null text is a separator (a <br> or whitespace between inline
        // elements): it adds a space to whatever line it falls in.
        const pieces: Array<{ owner: Element; text: string | null }> = [];
        const owners = new Set<Element>();
        let textNodes = 0;
        let capped = false;
        if (root) {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            if (n.nodeType === Node.ELEMENT_NODE) {
              const el = n as Element;
              if (el.tagName === "BR" && el.parentElement) pieces.push({ owner: el.parentElement, text: null });
              continue;
            }
            const owner = n.parentElement;
            if (!owner || owner.closest(SKIP)) continue;
            const value = n.nodeValue ?? "";
            if (!value.trim()) {
              pieces.push({ owner, text: null });
              continue;
            }
            textNodes++;
            if (textNodes > nodeCap) {
              capped = true;
              break;
            }
            pieces.push({ owner, text: value });
            owners.add(owner);
          }
        }

        const CONTROL =
          'a, button, input, select, textarea, [role="button"], [role="link"], ' +
          '[role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], ' +
          '[role="switch"], [role="combobox"], [tabindex]:not([tabindex="-1"])';
        const controls = Array.from(document.querySelectorAll(CONTROL));

        // ── 2. Visibility ─────────────────────────────────────────
        // Text has to be seen to count: a pre-rendered "Payment successful"
        // banner at opacity 0 must not read as success. So every element
        // that directly holds text is judged ("strict"). Controls only drop
        // out when they cannot be used either: a transparent file input or
        // checkbox still works, so opacity and clipping are not checked for
        // them, and a control keeps its full text — an icon button's
        // screen-reader-only label is its name.
        //
        // What is judged: display:none and content-visibility
        // (checkVisibility), visibility on the element itself (inherited, so
        // it also covers a display:contents holder whose box belongs to an
        // ancestor), opacity on it or an ancestor, an empty or 1px box,
        // clipping by clip, clip-path or overflow, and a position past the
        // page's top or left edge, text set below a readable size, and text
        // in nearly the colour of the backdrop where that backdrop is known.
        // Not judged: transparent text colour (gradient text uses it and is
        // visible), text-indent inside a box that is itself shown, and text
        // covered by another element.
        const jobs: Array<[Element, boolean]> = [];
        for (const o of owners) jobs.push([o, true]);
        for (const c of controls) jobs.push([c, false]);
        const shownText = new Set<Element>();
        const usable = new Set<Element>();
        // Elements that may paint behind text without being its ancestor
        // (a hero picture is usually a positioned sibling): media, background
        // images, and background colours with their luminance (-1 = not a
        // flat colour). Built on first need, which is rare.
        let painters: Array<[Element, number]> | null = null;
        let paintersOverCap = false;
        for (const [target, strict] of jobs) {
          const ownVisibility = getComputedStyle(target).visibility;
          if (ownVisibility === "hidden" || ownVisibility === "collapse") continue;
          // display:contents has no box of its own: judge it by the nearest
          // ancestor that has one, and measure its contents.
          let box: Element | null = target;
          while (box && getComputedStyle(box).display === "contents") box = box.parentElement;
          if (!box) continue;
          const check = (box as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
          if (check) {
            const shown = check.call(box, {
              checkOpacity: strict,
              opacityProperty: strict,
              checkVisibilityCSS: true,
              visibilityProperty: true,
            });
            if (!shown) continue;
          } else if (getComputedStyle(box).visibility !== "visible") {
            continue;
          }

          let rect: DOMRect;
          if (box === target) {
            rect = target.getBoundingClientRect();
          } else {
            const range = document.createRange();
            range.selectNodeContents(target);
            rect = range.getBoundingClientRect();
          }
          if (rect.width === 0 && rect.height === 0) continue;

          if (strict) {
            // The 1px box of the screen-reader-only recipe.
            if (rect.width <= 1 && rect.height <= 1) continue;
            // Past the page's top or left edge, where scrolling cannot reach
            // (left: -9999px).
            if (rect.right + window.scrollX <= 0 || rect.bottom + window.scrollY <= 0) continue;

            // Clipped away by itself or an ancestor: clip: rect(0 0 0 0),
            // clip-path: inset(50%), or a collapsed overflow:hidden panel.
            // Inside a scroll container any part can be scrolled into view,
            // so from there on the container's box is what is judged. Once
            // an absolutely positioned or fixed box is passed, outer overflow
            // may not apply, so it is no longer checked: this errs towards
            // keeping text. <body> and <html> are left out; their overflow
            // governs the window's scrolling.
            let left = rect.left;
            let top = rect.top;
            let right = rect.right;
            let bottom = rect.bottom;
            let clipped = false;
            let escaped = false;
            for (
              let a: Element | null = box;
              a && a !== document.body && a !== document.documentElement;
              a = a.parentElement
            ) {
              const s = getComputedStyle(a);
              const clipRect =
                /^rect\(\s*(-?[\d.]+)px,?\s*(-?[\d.]+)px,?\s*(-?[\d.]+)px,?\s*(-?[\d.]+)px\s*\)$/.exec(s.clip);
              if (clipRect && (s.position === "absolute" || s.position === "fixed")) {
                const [ct, cr, cb, cl] = clipRect.slice(1).map(Number) as [number, number, number, number];
                if (cr <= cl || cb <= ct) {
                  clipped = true;
                  break;
                }
              }
              const inset = /^inset\(\s*([\d.]+)%\s*\)$/.exec(s.clipPath);
              if (inset && Number(inset[1]) >= 50) {
                clipped = true;
                break;
              }
              if (a !== box && !escaped) {
                const ar = a.getBoundingClientRect();
                if (/hidden|clip/.test(s.overflowX)) {
                  left = Math.max(left, ar.left);
                  right = Math.min(right, ar.right);
                }
                if (/hidden|clip/.test(s.overflowY)) {
                  top = Math.max(top, ar.top);
                  bottom = Math.min(bottom, ar.bottom);
                }
                if (/auto|scroll|overlay/.test(s.overflowX)) {
                  left = ar.left;
                  right = ar.right;
                }
                if (/auto|scroll|overlay/.test(s.overflowY)) {
                  top = ar.top;
                  bottom = ar.bottom;
                }
                if (right - left <= 0 || bottom - top <= 0) {
                  clipped = true;
                  break;
                }
              }
              if (s.position === "absolute" || s.position === "fixed") escaped = true;
            }
            // What is left after clipping is the screen-reader-only 1px box
            // (text nested inside it has a box of its own).
            if (right - left <= 1 && bottom - top <= 1) clipped = true;
            if (clipped) continue;

            // Too small to read, or painted in the colour of what is behind
            // it. White 1px text on a white page is how a page hides
            // instructions meant for an AI from the person looking at it.
            // The colour is only judged where the backdrop is known: a
            // background image (also on a ::before or ::after), a filter or
            // blend mode on the way up, or a dark colour scheme with no opaque
            // background, leaves the text in, and so does anything else
            // painted under it (a picture, a background image, a panel of a
            // contrasting colour: a hero picture is usually a positioned
            // sibling, not an ancestor). Text with a shadow or an outline is
            // left in too.
            const ts = getComputedStyle(target);
            if (parseFloat(ts.fontSize) < minFontPx) continue;
            const RGBA = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)$/;
            const fill = RGBA.exec(ts.getPropertyValue("-webkit-text-fill-color") || ts.color);
            const outlined =
              ts.textShadow !== "none" || parseFloat(ts.getPropertyValue("-webkit-text-stroke-width") || "0") > 0;
            const fillAlpha = fill ? (fill[4] === undefined ? 1 : Number(fill[4])) : 0;
            if (fill && fillAlpha > 0 && !outlined) {
              // Background colours from the text outwards, down to the first
              // opaque one.
              const layers: Array<[number, number, number, number]> = [];
              let known = true;
              let opaque = false;
              for (let a: Element | null = box; a; a = a.parentElement) {
                const s = getComputedStyle(a);
                const backdrop = s.getPropertyValue("backdrop-filter");
                if (
                  s.backgroundImage !== "none" ||
                  s.filter !== "none" ||
                  s.mixBlendMode !== "normal" ||
                  (backdrop !== "" && backdrop !== "none")
                ) {
                  known = false;
                  break;
                }
                const bg = RGBA.exec(s.backgroundColor);
                if (!bg) {
                  known = false;
                  break;
                }
                // A ::before or ::after with a background paints between this
                // box's own background and its content.
                for (const pseudo of ["::before", "::after"]) {
                  const ps = getComputedStyle(a, pseudo);
                  if (ps.content === "none" || ps.content === "normal") continue;
                  const pb = RGBA.exec(ps.backgroundColor);
                  if (ps.backgroundImage !== "none" || !pb || (pb[4] === undefined ? 1 : Number(pb[4])) > 0) {
                    known = false;
                  }
                }
                if (!known) break;
                const bgAlpha = bg[4] === undefined ? 1 : Number(bg[4]);
                if (bgAlpha > 0) layers.push([Number(bg[1]), Number(bg[2]), Number(bg[3]), bgAlpha]);
                if (bgAlpha >= 1) {
                  opaque = true;
                  break;
                }
              }
              if (known && !opaque && /dark/.test(getComputedStyle(document.documentElement).colorScheme)) {
                known = false;
              }
              if (known) {
                // Paint the layers over a white canvas, then the text over them.
                let r = 255;
                let g = 255;
                let b = 255;
                for (let i = layers.length - 1; i >= 0; i--) {
                  const [lr, lg, lb, la] = layers[i] as [number, number, number, number];
                  r = la * lr + (1 - la) * r;
                  g = la * lg + (1 - la) * g;
                  b = la * lb + (1 - la) * b;
                }
                const colours = [
                  [
                    fillAlpha * Number(fill[1]) + (1 - fillAlpha) * r,
                    fillAlpha * Number(fill[2]) + (1 - fillAlpha) * g,
                    fillAlpha * Number(fill[3]) + (1 - fillAlpha) * b,
                  ],
                  [r, g, b],
                ];
                // WCAG relative luminance of text and backdrop.
                const WEIGHTS = [0.2126, 0.7152, 0.0722];
                const lum = [0, 0];
                for (let k = 0; k < 2; k++) {
                  for (let ch = 0; ch < 3; ch++) {
                    const v = (colours[k] as number[])[ch]! / 255;
                    const linear = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
                    lum[k]! += WEIGHTS[ch]! * linear;
                  }
                }
                const ratio = (Math.max(lum[0]!, lum[1]!) + 0.05) / (Math.min(lum[0]!, lum[1]!) + 0.05);
                if (ratio < minContrast) {
                  // Nearly the colour of its ancestors' background. It still
                  // shows if something else is painted under it.
                  if (painters === null) {
                    painters = [];
                    const all = root ? root.getElementsByTagName("*") : [];
                    if (all.length > painterCap) paintersOverCap = true;
                    else {
                      for (const el of Array.from(all)) {
                        if (/^(img|picture|video|canvas|svg|iframe|object|embed)$/i.test(el.tagName)) {
                          painters.push([el, -1]);
                          continue;
                        }
                        const ps = getComputedStyle(el);
                        let pseudoPaint = false;
                        for (const pseudo of ["::before", "::after"]) {
                          const pp = getComputedStyle(el, pseudo);
                          if (pp.content === "none" || pp.content === "normal") continue;
                          const ppb = RGBA.exec(pp.backgroundColor);
                          if (pp.backgroundImage !== "none" || !ppb || (ppb[4] === undefined ? 1 : Number(ppb[4])) > 0) {
                            pseudoPaint = true;
                          }
                        }
                        if (ps.backgroundImage !== "none" || pseudoPaint) {
                          painters.push([el, -1]);
                          continue;
                        }
                        const pb = RGBA.exec(ps.backgroundColor);
                        if (!pb) {
                          painters.push([el, -1]);
                          continue;
                        }
                        if (pb[4] !== undefined && Number(pb[4]) === 0) continue;
                        let pl = 0;
                        for (let ch = 0; ch < 3; ch++) {
                          const v = Number(pb[ch + 1]) / 255;
                          pl += WEIGHTS[ch]! * (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
                        }
                        painters.push([el, pl]);
                      }
                    }
                  }
                  let underlaid = paintersOverCap;
                  for (const [el, pl] of painters) {
                    if (underlaid) break;
                    if (el === box || el.contains(box) || target.contains(el)) continue;
                    if (pl >= 0) {
                      const pr = (Math.max(lum[0]!, pl) + 0.05) / (Math.min(lum[0]!, pl) + 0.05);
                      if (pr < minContrast) continue;
                    }
                    const er = el.getBoundingClientRect();
                    if (er.width <= 1 || er.height <= 1) continue;
                    if (er.right > rect.left && er.left < rect.right && er.bottom > rect.top && er.top < rect.bottom) {
                      underlaid = true;
                    }
                  }
                  if (!underlaid) continue;
                }
              }
            }
          }
          (strict ? shownText : usable).add(target);
        }

        // ── 3. Controls ───────────────────────────────────────────
        const interactive: Array<{
          tag: string;
          id: string;
          type: string;
          role: string;
          ariaLabel: string;
          placeholder: string;
          href: string;
          absHref: string;
          text: string;
          value: string;
          disabled: boolean;
        }> = [];
        let totalInteractive = 0;
        const listedInFull = new Set<Element>();
        // Redact sensitive field values before they leave the machine for the
        // LLM. The screenshot path masks password/secret/card inputs; this
        // text path must too, or a typed password/OTP/token/server-reflected
        // secret leaks even with --redact-inputs on.
        const SENSITIVE_HINT =
          /pass|pwd|otp|2fa|mfa|cvc|cvv|card|ssn|secret|token|auth|session|\bpin\b|bearer|csrf|xsrf|credential|security[-_]?code|account[-_]?number/i;
        for (const el of controls) {
          if (!usable.has(el)) continue;
          totalInteractive++;
          if (interactive.length >= maxEl) continue;

          const tag = el.tagName.toLowerCase();
          const typeProp = (el as HTMLInputElement).type;
          const type = typeof typeProp === "string" ? typeProp : "";
          const placeholder = el.getAttribute("placeholder") ?? "";
          const ariaLabel = el.getAttribute("aria-label") ?? "";
          const href = tag === "a" ? (el.getAttribute("href") ?? "") : "";
          let absHref = "";
          if (href) {
            try {
              absHref = new URL(href, document.baseURI).href;
            } catch {
              absHref = "";
            }
          }
          const fieldName = (el.getAttribute("name") ?? "").toLowerCase();
          const fieldAutocomplete = (el.getAttribute("autocomplete") ?? "").toLowerCase();
          const isSensitiveField =
            type === "password" ||
            type === "hidden" ||
            SENSITIVE_HINT.test(fieldName) ||
            SENSITIVE_HINT.test((el.id ?? "").toLowerCase()) ||
            SENSITIVE_HINT.test(fieldAutocomplete) ||
            SENSITIVE_HINT.test(placeholder) ||
            SENSITIVE_HINT.test(ariaLabel);
          const rawValue =
            tag === "input" || tag === "select" || tag === "textarea"
              ? ((el as HTMLInputElement).value ?? "")
              : "";
          interactive.push({
            tag,
            id: el.id ?? "",
            type,
            role: el.getAttribute("role") ?? "",
            ariaLabel,
            placeholder,
            href,
            absHref,
            text: (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60),
            value: !rawValue ? "" : isSensitiveField ? "[redacted]" : rawValue.slice(0, 30),
            disabled: Boolean((el as HTMLButtonElement).disabled),
          });
          // The list shows a control's first 60 characters; when that is
          // all of its text, the text need not be repeated below.
          if ((el.textContent ?? "").trim().replace(/\s+/g, " ").length <= 60) listedInFull.add(el);
        }

        // ── 4. Group visible text into lines ──────────────────────
        // Each text node belongs to its nearest block-level ancestor, so a
        // nested element's text is never counted twice and an inline <b>
        // stays inside its sentence. Text inside a heading is a heading
        // line; text inside a table cell joins its row. A line made only of
        // control labels the list above already shows in full (a lone
        // button, a menu of links) is not repeated; a sentence with a link
        // in it keeps all of its words.
        const blockOf = new Map<Element, Element>();
        const lineOrder: Array<{ key: Element; kind: "text" | "row" | "heading" }> = [];
        const lineSeen = new Set<Element>();
        const lineHasOwnText = new Set<Element>();
        const acc = new Map<Element, { text: string; last: Element | null }>();
        for (const piece of pieces) {
          let block = blockOf.get(piece.owner);
          if (!block) {
            const path: Element[] = [];
            for (let a: Element | null = piece.owner; a && a !== root; a = a.parentElement) {
              const known = blockOf.get(a);
              if (known) {
                block = known;
                break;
              }
              path.push(a);
              const d = getComputedStyle(a).display;
              if (!(d.startsWith("inline") || d === "contents" || d.startsWith("ruby"))) {
                block = a;
                break;
              }
            }
            if (!block) block = root as Element;
            for (const e of path) blockOf.set(e, block);
          }

          const heading = block.closest("h1, h2, h3, h4, h5, h6");
          const cell = heading ? null : block.closest("td, th");
          const accKey = heading ?? cell ?? block;

          if (piece.text === null) {
            const entry = acc.get(accKey);
            if (entry) entry.text += " ";
            continue;
          }
          if (!shownText.has(piece.owner)) continue;

          const lineKey = heading ?? (cell ? (cell.parentElement ?? cell) : block);
          if (!lineSeen.has(lineKey)) {
            lineSeen.add(lineKey);
            lineOrder.push({ key: lineKey, kind: heading ? "heading" : cell ? "row" : "text" });
          }
          const control = piece.owner.closest(CONTROL);
          if (!control || !listedInFull.has(control)) lineHasOwnText.add(lineKey);
          let entry = acc.get(accKey);
          if (!entry) {
            entry = { text: "", last: null };
            acc.set(accKey, entry);
          }
          // Two blocks inside one heading or cell are separate words.
          if (entry.last && entry.last !== block) entry.text += " ";
          entry.text += piece.text;
          entry.last = block;
        }

        // ── 5. Lines, within the budget ───────────────────────────
        const headings: string[] = [];
        let headingsTotal = 0;
        const lines: string[] = [];
        const emitted = new Set<string>();
        let shown = 0;
        let total = 0;
        let full = false;
        for (const { key, kind } of lineOrder) {
          if (kind !== "heading" && !lineHasOwnText.has(key)) continue;
          let text: string;
          if (kind === "row") {
            const cells: string[] = [];
            for (const c of Array.from(key.children)) {
              if (c.tagName !== "TD" && c.tagName !== "TH") continue;
              cells.push((acc.get(c)?.text ?? "").replace(/\s+/g, " ").trim());
            }
            text = cells.join(" | ").trim();
          } else {
            text = (acc.get(key)?.text ?? "").replace(/\s+/g, " ").trim();
          }
          // Punctuation or symbols alone (a bullet, a separator bar) say nothing.
          if (!/[\p{L}\p{N}]/u.test(text)) continue;

          if (kind === "heading") {
            headingsTotal++;
            if (headings.length < headingsMax) {
              const cut = text.length > headingMax ? text.slice(0, headingMax - 1) + "…" : text;
              headings.push(`${key.tagName.toLowerCase()}: ${cut}`);
            }
            continue;
          }

          // The same line twice (a repeated label, a sticky header cloned
          // for scrolling) is listed once.
          if (emitted.has(text)) continue;
          emitted.add(text);
          total += (total > 0 ? 1 : 0) + text.length;
          if (full) continue;

          let line = text.length > lineMax ? text.slice(0, lineMax - 1) + "…" : text;
          const room = maxText - shown - (lines.length > 0 ? 1 : 0);
          if (line.length > room) {
            full = true;
            // Too little room left for a useful fragment.
            if (room < 20) continue;
            line = line.slice(0, room - 1) + "…";
          }
          shown += (lines.length > 0 ? 1 : 0) + line.length;
          lines.push(line);
        }

        return {
          title: document.title,
          headings,
          headingsTotal,
          interactive,
          totalInteractive,
          lines,
          textShown: shown,
          textTotal: total,
          textCapped: capped,
        };
      },
      {
        maxEl: maxElements,
        maxText: maxTextLength,
        lineMax: LINE_MAX,
        headingMax: HEADING_MAX,
        headingsMax: HEADINGS_MAX,
        nodeCap: TEXT_NODE_CAP,
        minFontPx: MIN_FONT_PX,
        minContrast: MIN_CONTRAST,
        painterCap: PAINTER_SCAN_CAP,
      },
    )
    .catch(() => null);

  if (!raw) {
    return {
      url,
      title: "(unable to read page)",
      elements: "[Interactive Elements]\n(unable to read DOM)",
      outline: "[Interactive Elements]\n(unable to read DOM)",
      totalInteractive: 0,
      textContent: "",
    };
  }

  const headings = Array.isArray(raw.headings) ? raw.headings : [];
  const controls = Array.isArray(raw.interactive) ? raw.interactive : [];
  const lines = Array.isArray(raw.lines) ? raw.lines : [];
  const total = Number.isFinite(raw.totalInteractive) ? raw.totalInteractive : controls.length;

  const headingSection = headings.length
    ? [
        "[Headings]",
        ...headings,
        ...(raw.headingsTotal > headings.length
          ? [`(+${raw.headingsTotal - headings.length} more headings)`]
          : []),
      ].join("\n")
    : "";

  const countLabel =
    total === 0
      ? "none"
      : controls.length < total
        ? `showing first ${controls.length} of ${total}`
        : String(total);
  const interactiveSection = [
    `[Interactive Elements] (${countLabel})`,
    ...controls.map((c) => formatControl(c, url)),
  ].join("\n");

  const textLines = [...lines];
  if (raw.textCapped || raw.textTotal > raw.textShown) {
    const of = raw.textCapped
      ? `more than ${raw.textTotal.toLocaleString("en-US")}`
      : raw.textTotal.toLocaleString("en-US");
    textLines.push(`(truncated: showing ${raw.textShown.toLocaleString("en-US")} of ${of} characters)`);
  }
  const textContent = textLines.join("\n");

  const outline = [headingSection, interactiveSection].filter(Boolean).join("\n\n");
  const elements = [outline, textContent && `[Visible Text]\n${textContent}`].filter(Boolean).join("\n\n");

  return {
    url,
    title: collapse(String(raw.title ?? "")),
    elements,
    outline,
    totalInteractive: total,
    textContent,
  };
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

/**
 * A quoted attribute value. JSON quoting escapes quotes and control
 * characters, so a value cannot end its attribute early or start a line
 * that reads as another control or section.
 */
function quote(s: string): string {
  return JSON.stringify(collapse(s));
}

function withoutFragment(u: string): string {
  const hash = u.indexOf("#");
  return hash === -1 ? u : u.slice(0, hash);
}

/**
 * The address a link is shown with: absolute, with credentials redacted. A
 * link to a place on the same page is shown as its `#fragment` — only when
 * it really stays on this page: with a `<base>` pointing elsewhere, `#x`
 * leads to another document and is shown in full.
 */
function displayHref(raw: string, abs: string, pageUrl: string): string {
  const written = raw.trim();
  let shown: string;
  if (written.startsWith("#") && (!abs || withoutFragment(abs) === withoutFragment(pageUrl))) {
    // A parsed URL drops an empty fragment, so `#` alone is kept as written.
    const redacted = redactUrl(abs || written);
    const hash = redacted.indexOf("#");
    shown = hash === -1 ? "#" : redacted.slice(hash);
  } else {
    shown = redactUrl(abs || written);
  }
  return shown.length > HREF_MAX ? shown.slice(0, HREF_MAX - 1) + "…" : shown;
}

function formatControl(c: RawControl, pageUrl: string): string {
  const id = c.id ? (/^[A-Za-z][\w-]*$/.test(c.id) ? `#${c.id}` : `#${quote(c.id)}`) : "";
  const href = c.href ? displayHref(c.href, c.absHref, pageUrl) : "";
  return [
    `<${c.tag}${id}`,
    c.type && c.type !== "submit" ? ` type=${quote(c.type)}` : "",
    c.role ? ` role=${quote(c.role)}` : "",
    c.ariaLabel ? ` aria-label=${quote(c.ariaLabel)}` : "",
    c.placeholder ? ` placeholder=${quote(c.placeholder)}` : "",
    href ? ` href=${quote(href)}` : "",
    c.disabled ? " [disabled]" : "",
    ">",
    c.text ? ` ${quote(c.text)}` : "",
    c.value ? ` value=${quote(c.value)}` : "",
  ]
    .filter(Boolean)
    .join("");
}

/**
 * Format a DomSummary as a compact string for LLM prompts. The page address
 * is shown with credentials redacted.
 */
export function formatDomSummary(summary: DomSummary): string {
  return [
    `URL: ${redactUrl(summary.url)}`,
    `Title: ${collapse(summary.title)}`,
    "",
    summary.elements,
  ].join("\n");
}
