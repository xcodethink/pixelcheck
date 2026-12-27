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

import type { ElementHandle, Page } from "playwright";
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
   * The headings listed under `[Headings]`, in page order: visible `h1`–`h6`
   * only, at most 20, each as `"<tag>: <text>"`. The `see`, `act` and
   * `extract` results return this as `dom.headings`, so the list always
   * agrees with the summary. Always set by `extractDomSummary`; optional so
   * a summary built by hand (for `formatDomSummary`) need not carry it.
   */
  headings?: string[];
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
 * Text below MIN_CONTRAST still counts as seen when its hue or saturation
 * differs from what is behind it by at least this much (distance in a*, b* of
 * CIELAB). Red on a grey of the same lightness has a luminance ratio of 1.0
 * and a gap of 105; #ee9 on #ddd, a low-contrast badge, has 43; white on a
 * faint pink #fff8f8 has 2.5.
 */
const MIN_CHROMA_GAP = 10;
/**
 * Text drawn at less than this opacity (its own times its ancestors') counts
 * as hidden. Even black on white is then below MIN_CONTRAST.
 */
const MIN_OPACITY = 0.05;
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
  /** The first `CONTROL_TEXT_MAX` characters of the control's text. */
  text: string;
  /** True when the control's text is longer than `text`. */
  textCut: boolean;
  /** Already masked in the page when the field is sensitive. */
  value: string;
  /** The value's full length when `value` holds only its start, else 0. */
  valueTotal: number;
  /**
   * Matches `:disabled` (its own `disabled`, or inside a disabled
   * `<fieldset>`), or has `aria-disabled="true"`.
   */
  disabled: boolean;
  /** A text field whose `readonly` applies, or `aria-readonly="true"`. */
  readonly?: boolean;
  /** Matches `:required`, or has `aria-required="true"`. */
  required?: boolean;
  /**
   * Whether the control is ticked: a checkbox or radio's live state (a
   * checkbox in its indeterminate state is "mixed"), or `aria-checked` on
   * anything else. Empty when the control has no such state.
   */
  checked: "" | "true" | "false" | "mixed";
  /** `aria-pressed`, when it holds one of its defined values. */
  pressed: "" | "true" | "false" | "mixed";
  /** `aria-expanded`, when it holds one of its defined values. */
  expanded: "" | "true" | "false";
  /**
   * The values of the selected options of a `<select multiple>`, at most
   * `SELECTED_MAX` of them; null for every other control, and for a
   * sensitive field.
   */
  selected: string[] | null;
  /** How many options of a `<select multiple>` are selected. */
  selectedTotal: number;
  /** How many options a `<select>` has; null for every other control. */
  options: number | null;
  /** An element made editable with `contenteditable`. */
  editable?: boolean;
}

/** On a field that was filled from the user's password store: whatever its type and name become, what is in it is a secret. */
export const SECRET_FIELD_MARKER = "data-pixelcheck-secret";

/**
 * A field whose name, id, `autocomplete`, placeholder or label matches this
 * holds something that must not be shown: its value is masked in the page
 * summary, and in screenshots (src/core/recorder.ts). Passed into the page
 * as a string, so every reader of field values uses one list.
 *
 * It covers every name the screenshot masking matched before the two
 * shared it (`cc_number`, `aws_secret`, ...), except a bare "pin" inside
 * another word ("shipping", "spinner", "pincode" as a postal code): "pin"
 * counts as a word of its own, including in camelCase names such as
 * `userPin`, which readers split at each lowercase-to-uppercase step.
 */
export const SENSITIVE_FIELD_HINT =
  "pass|pwd|otp|2fa|mfa|cvc|cvv|card|cc[-_]?num|ssn|secret|token|auth|session|(?:^|[^a-z])pin(?:[^a-z]|$)|bearer|csrf|xsrf|credential|security[-_]?code|account[-_]?number|api[-_]?key|access[-_]?key|aws[-_]?(?:access|secret)|private[-_]?key|recovery[-_]?code|backup[-_]?code|social[-_]?security";

/**
 * Words that contain one of the terms above and name nothing secret:
 * "author" holds "auth", "passenger" and "compass" hold "pass", "discard"
 * holds "card". Readers take them out of a name before they look for the
 * terms, so `article_author` is shown and `author_token` is not. Only as
 * words of their own: next to another letter ("encompass") they stay.
 *
 * Every reader looks at a name twice: split at each lowercase-to-uppercase
 * step (`userPin` as `user_Pin`) and as it is written.
 */
export const SAFE_FIELD_WORDS = "(?<![a-z])(?:authors?|passengers?|discard|compass)(?![a-z])";

/** How much of a control's own text its line shows. */
const CONTROL_TEXT_MAX = 60;
/** How much of a field's value its line shows. */
const CONTROL_VALUE_MAX = 100;
/** How many selected options of a `<select multiple>` its line lists. */
const SELECTED_MAX = 10;
/** How many images that did not load the visible text lists. */
const BROKEN_IMAGES_MAX = 20;
/** How much of such an image's alt text its line shows. */
const ALT_TEXT_MAX = 100;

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
  /** Images shown on the page whose file did not load, listed or not. */
  brokenImages: number;
  /** Places whose content the summary does not read, counted when shown on the page. */
  unread: {
    frames: number;
    openShadowRoots: number;
    closedHosts: number;
    /** Canvases: what is drawn on them is not text. */
    canvases?: number;
    /** Elements whose ::before or ::after shows letters or numbers. */
    pseudoText?: number;
  };
}

/**
 * Extract a compact DOM summary optimized for LLM context windows.
 * Includes interactive elements, headings, and visible text. When the page
 * cannot be read (it navigated away meanwhile, for one), the summary says
 * so in its text; `readDomSummary` throws instead.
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
  try {
    return await readDomSummary(page, maxElements, maxTextLength);
  } catch {
    return {
      url,
      title: "(unable to read page)",
      elements: "[Interactive Elements]\n(unable to read DOM)",
      outline: "[Interactive Elements]\n(unable to read DOM)",
      headings: [],
      totalInteractive: 0,
      textContent: "",
    };
  }
}

export interface DomReadOptions {
  /** Longest a line of visible text may be before it is cut. Default 200. */
  lineMax?: number;
  /** Read only what is inside this element. */
  within?: ElementHandle<Element> | null;
  /** Leave the list of controls out of the outline. */
  withoutControls?: boolean;
}

/** Most links and other controls `readPageText` lists. */
const PAGE_CONTROLS_MAX = 1_000;
/** Longest the visible text `readPageText` returns may be. */
const PAGE_TEXT_MAX = 500_000;
/** Longest one line of it may be. */
const PAGE_LINE_MAX = 20_000;

/**
 * All the visible text of the page, then its headings, links and other
 * controls, as the DOM summary writes them but without its short limits.
 * With `selector`, only of the first element it matches. Throws when the
 * page cannot be read or nothing matches.
 */
export async function readPageText(page: Page, selector?: string): Promise<string> {
  const within = selector ? await page.$(selector) : null;
  if (selector && !within) throw new Error(`Nothing on the page matches the selector ${JSON.stringify(selector)}.`);
  const summary = await readDomSummary(page, PAGE_CONTROLS_MAX, PAGE_TEXT_MAX, {
    lineMax: PAGE_LINE_MAX,
    within: within as ElementHandle<Element> | null,
  });
  return [summary.textContent, summary.outline].filter(Boolean).join("\n\n");
}

/**
 * The DOM summary, as `extractDomSummary` returns it, or an error when the
 * page cannot be read: a result built from it then has no summary at all
 * rather than one with no headings and no controls.
 */
export async function readDomSummary(
  page: Page,
  maxElements = 50,
  maxTextLength = 500,
  { lineMax = LINE_MAX, within = null, withoutControls = false }: DomReadOptions = {},
): Promise<DomSummary> {
  const url = page.url();

  // Everything inside this callback runs in the page. It defines no named
  // functions: under tsx, esbuild wraps a function declaration, and an arrow
  // function assigned straight to a name, in `__name(...)`, which does not
  // exist in the page, and the whole evaluate would throw. Helpers are arrow
  // functions in an array literal, destructured into names
  // (`const [a, b] = [(…) => …, (…) => …]`), which esbuild leaves alone.
  // tests/integration/dom-summary-under-tsx.test.ts loads this file through
  // tsx to check it.
  const raw: RawSummary | null = await page
    .evaluate(
      ({
        maxEl,
        maxText,
        lineMax,
        headingMax,
        headingsMax,
        nodeCap,
        minFontPx,
        minContrast,
        minChromaGap,
        painterCap,
        minOpacity,
        textMax,
        valueMax,
        selectedMax,
        brokenMax,
        altMax,
        sensitiveHint,
        secretMarker,
        safeWords,
        scope,
      }) => {
        const root = scope ?? document.body;
        const SKIP = "script,style,noscript,template,textarea,select,datalist,svg title,svg desc";

        // ── 1. Text nodes, in document order ──────────────────────
        // A null text is a separator (a <br> or whitespace between inline
        // elements): it adds a space to whatever line it falls in. An image
        // whose file did not load is noted at its place, to get a line there.
        const pieces: Array<{ owner: Element; text: string | null; image?: HTMLImageElement }> = [];
        const owners = new Set<Element>();
        let textNodes = 0;
        let capped = false;
        if (root) {
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            if (n.nodeType === Node.ELEMENT_NODE) {
              const el = n as Element;
              if (el.tagName === "BR" && el.parentElement) pieces.push({ owner: el.parentElement, text: null });
              // Finished loading with nothing to draw. One that never had an
              // address (a lazy-loading script fills it in later) is also
              // "complete", but nothing failed.
              if (el.tagName === "IMG" && el.parentElement) {
                const image = el as HTMLImageElement;
                if (image.complete && image.naturalWidth === 0 && (image.currentSrc || image.hasAttribute("src"))) {
                  pieces.push({ owner: el.parentElement, text: null, image });
                }
              }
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

        // An <a> with no address, role, tabindex or onclick is plain text:
        // it cannot be focused or followed. `*|href` also covers the
        // xlink:href of a link inside an SVG. A click handler added by
        // script leaves no trace in the page, so an element that has only
        // that is not listed; an onclick on <html> or <body> is the page's
        // own, not a control's.
        const EDITABLE = '[contenteditable]:not([contenteditable="false" i])';
        const OWN_CONTROL =
          'a[*|href], a[role], a[tabindex], a[onclick], button, input, select, textarea, [role="button"], [role="link"], ' +
          '[role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], ' +
          '[role="switch"], [role="combobox"], [tabindex]:not([tabindex="-1"])';
        // These are usable too, but their words are also the page's text: a
        // question above its answer, a paragraph being edited, a table row.
        const TEXT_CONTROL = `details > summary:first-of-type, ${EDITABLE}, [onclick]:not(html, body)`;
        const CONTROL = `${OWN_CONTROL}, ${TEXT_CONTROL}`;
        const controls = Array.from((scope ?? document).querySelectorAll(CONTROL));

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
        // ancestor), opacity (its own times its ancestors'), an empty or 1px
        // box, clipping by clip, clip-path or overflow (the element's own
        // included), a position past the page's top or left edge or fixed
        // outside the window, the content of a closed <details> other than
        // its <summary>, text set below a readable size, and text in nearly
        // the colour of the backdrop where that backdrop is known.
        // Not judged: transparent text colour (gradient text uses it and is
        // visible), text-indent inside a box that is itself shown, text
        // covered by another element, text over a picture, which counts
        // whatever the picture's opacity, and paint order: something under
        // the letters counts even when a negative z-index puts it behind an
        // opaque background above it.
        // Whether `rect`, the box measured for `box` (or for what a
        // display:contents element inside it renders), cannot be seen.
        //
        // Past the page's top or left edge, where scrolling cannot reach
        // (left: -9999px). Or fixed to the window outside it, where
        // scrolling does not move it (position:fixed; top:110vh), unless an
        // ancestor of the fixed box (see movesFixed) makes it scroll with
        // the page.
        //
        // Clipped away by itself or an ancestor: clip: rect(0 0 0 0),
        // clip-path: inset(50%), or a collapsed overflow:hidden panel,
        // whether the text sits in it directly or further down.
        // Inside a scroll container any part can be scrolled into view,
        // so from there on the container's box is what is judged. Once
        // an absolutely positioned or fixed box is passed, outer overflow
        // may not apply, so it is no longer checked: this errs towards
        // keeping text. <body> and <html> are left out; their overflow
        // governs the window's scrolling.
        //
        // `faded` says whether `box` is drawn at less than MIN_OPACITY, its
        // own opacity times its ancestors'.
        // What makes an ancestor hold a fixed box, so that it scrolls with the
        // page: a transform (or translate, rotate, scale, perspective,
        // offset-path, offset-position, preserve-3d), a filter or backdrop
        // filter, layout or paint containment (content-visibility: auto
        // applies it), or will-change naming one of these. Size and style
        // containment, container-type and will-change: opacity do not. The
        // will-change list is every property Chromium treats so.
        const [movesFixed] = [
          (s: CSSStyleDeclaration): boolean => {
            const holders = [
              "transform",
              "translate",
              "rotate",
              "scale",
              "perspective",
              "offset-path",
              "filter",
              "backdrop-filter",
            ];
            return (
              holders.some((p) => !/^(none)?$/.test(s.getPropertyValue(p))) ||
              !/^(normal|auto)?$/.test(s.getPropertyValue("offset-position")) ||
              s.getPropertyValue("transform-style") === "preserve-3d" ||
              /\b(layout|paint|content|strict)\b/.test(s.contain) ||
              s.getPropertyValue("content-visibility") === "auto" ||
              s.willChange
                .split(",")
                .some((v) => [...holders, "offset-position", "transform-style", "contain"].includes(v.trim()))
            );
          },
        ];
        const [outOfSight, faded] = [
          (box: Element, rect: DOMRect): boolean => {
            if (rect.right + window.scrollX <= 0 || rect.bottom + window.scrollY <= 0) return true;
            let left = rect.left;
            let top = rect.top;
            let right = rect.right;
            let bottom = rect.bottom;
            let escaped = false;
            // Null until a fixed box is passed; then whether it stays put
            // in the window.
            let pinned: boolean | null = null;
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
                if (cr <= cl || cb <= ct) return true;
              }
              const inset = /^inset\(\s*([\d.]+)%\s*\)$/.exec(s.clipPath);
              if (inset && Number(inset[1]) >= 50) return true;
              if (pinned !== null && movesFixed(s)) pinned = false;
              if (a === box && !/^(inline|contents)$/.test(s.display)) {
                // Its own overflow clips what it holds. Only an axis that
                // clips is judged: text spilling out of a 0-height box
                // with overflow visible is seen.
                const ar = a.getBoundingClientRect();
                if (s.overflowX !== "visible") {
                  const clips = /hidden|clip/.test(s.overflowX);
                  left = clips ? Math.max(left, ar.left) : ar.left;
                  right = clips ? Math.min(right, ar.right) : ar.right;
                  if (right - left <= 0) return true;
                }
                if (s.overflowY !== "visible") {
                  const clips = /hidden|clip/.test(s.overflowY);
                  top = clips ? Math.max(top, ar.top) : ar.top;
                  bottom = clips ? Math.min(bottom, ar.bottom) : ar.bottom;
                  if (bottom - top <= 0) return true;
                }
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
                if (right - left <= 0 || bottom - top <= 0) return true;
              }
              if (s.position === "absolute" || s.position === "fixed") escaped = true;
              if (s.position === "fixed" && pinned === null) pinned = true;
            }
            if (pinned) {
              for (const outer of [document.body, document.documentElement]) {
                if (outer && movesFixed(getComputedStyle(outer))) pinned = false;
              }
            }
            // What is left after clipping does not move once a fixed box is
            // passed.
            if (pinned && (right <= 0 || bottom <= 0 || left >= window.innerWidth || top >= window.innerHeight)) {
              return true;
            }
            // What is left after clipping is the screen-reader-only 1px box
            // (text nested inside it has a box of its own).
            return right - left <= 1 && bottom - top <= 1;
          },
          (box: Element): boolean => {
            let alpha = 1;
            for (let a: Element | null = box; a; a = a.parentElement) {
              const s = getComputedStyle(a);
              // display:contents has no box for its opacity to apply to.
              if (s.display !== "contents") alpha *= parseFloat(s.opacity);
            }
            return alpha < minOpacity;
          },
        ];

        const jobs: Array<[Element, boolean]> = [];
        for (const o of owners) jobs.push([o, true]);
        for (const c of controls) jobs.push([c, false]);
        const shownText = new Set<Element>();
        const usable = new Set<Element>();
        // Things that may paint under text without being its ancestor (a hero
        // picture is usually a positioned sibling), with their boxes. Built on
        // first need, which is rare.
        let underlays: Array<[Element, DOMRect]> | null = null;
        let underlaysOverCap = false;
        // The canvas is white unless the page asks for dark: the root's
        // color-scheme, or while that is "normal", the color-scheme meta
        // (Chromium honours one anywhere in the document). For a reader who
        // prefers dark the canvas can be dark whatever the page says.
        let scheme = getComputedStyle(document.documentElement).colorScheme;
        if (scheme === "normal") {
          for (const meta of Array.from(document.querySelectorAll('meta[name="color-scheme" i]'))) {
            const content = (meta.getAttribute("content") ?? "").trim();
            if (content) {
              scheme = content;
              break;
            }
          }
        }
        const schemeWords = scheme.toLowerCase().split(/\s+/);
        const whiteCanvas =
          !matchMedia("(prefers-color-scheme: dark)").matches &&
          !(schemeWords.includes("dark") && !schemeWords.includes("light"));
        // Two helpers, held in an array so that no name is bound to them (see
        // the note at the top of this callback). toRgba reads any computed
        // colour, oklch() and color() included, as [r, g, b, alpha] through a
        // 1×1 canvas that is never attached to the page; null when it cannot.
        // readable says whether a colour painted over an opaque one can be
        // told apart from it: by the WCAG luminance ratio, or failing that by
        // hue and saturation (a*, b* in CIELAB).
        let probe: CanvasRenderingContext2D | null | undefined;
        // Linear sRGB to CIE XYZ (D65); the middle row is luminance.
        const XYZ = [
          [0.4124, 0.3576, 0.1805],
          [0.2126, 0.7152, 0.0722],
          [0.0193, 0.1192, 0.9505],
        ];
        const WHITE = [0.95047, 1, 1.08883];
        const [toRgba, readable] = [
          (value: string): number[] | null => {
            const m = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)$/.exec(value);
            if (m) return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
            if (probe === undefined) {
              probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
            }
            if (!probe) return null;
            probe.fillStyle = "#010203";
            probe.fillStyle = value;
            if (probe.fillStyle === "#010203") return null;
            probe.clearRect(0, 0, 1, 1);
            probe.fillRect(0, 0, 1, 1);
            const px = probe.getImageData(0, 0, 1, 1).data;
            return [px[0]!, px[1]!, px[2]!, px[3]! / 255];
          },
          (fg: number[], bg: number[]): boolean => {
            const xyz = [
              [0, 0, 0],
              [0, 0, 0],
            ];
            for (let ch = 0; ch < 3; ch++) {
              const pair = [(fg[3]! * fg[ch]! + (1 - fg[3]!) * bg[ch]!) / 255, bg[ch]! / 255];
              for (let k = 0; k < 2; k++) {
                const v = pair[k]!;
                const lin = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
                for (let row = 0; row < 3; row++) xyz[k]![row]! += XYZ[row]![ch]! * lin;
              }
            }
            const y0 = xyz[0]![1]!;
            const y1 = xyz[1]![1]!;
            if ((Math.max(y0, y1) + 0.05) / (Math.min(y0, y1) + 0.05) >= minContrast) return true;
            const ab = [
              [0, 0],
              [0, 0],
            ];
            for (let k = 0; k < 2; k++) {
              const f = [0, 0, 0];
              for (let row = 0; row < 3; row++) {
                const t = xyz[k]![row]! / WHITE[row]!;
                f[row] = t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116;
              }
              ab[k] = [500 * (f[0]! - f[1]!), 200 * (f[1]! - f[2]!)];
            }
            return Math.hypot(ab[0]![0]! - ab[1]![0]!, ab[0]![1]! - ab[1]![1]!) >= minChromaGap;
          },
        ] as const;
        for (const [target, strict] of jobs) {
          // Inert content cannot be focused or clicked.
          if (!strict && target.closest("[inert]")) continue;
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
          // A closed <details> shows only its <summary>. checkVisibility
          // already says so for an element inside it; text sitting directly
          // in it belongs to the <details> itself, which is shown. A closed
          // <details> that is itself a control is shown too.
          const summary = target.closest("summary");
          if (
            (strict || box !== target) &&
            box.tagName === "DETAILS" &&
            !(box as HTMLDetailsElement).open &&
            summary?.parentElement !== box
          ) {
            continue;
          }
          if (strict && faded(box)) continue;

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
            if (outOfSight(box, rect)) continue;

            // Too small to read, or painted in the colour of what is behind
            // it. White 1px text on a white page is how a page hides
            // instructions meant for an AI from the person looking at it.
            // The colour is only judged where the backdrop is known: a
            // background image, filter or blend mode on the way up, a ::before
            // or ::after backdrop there, or a canvas that may be dark, leaves
            // the text in. So does anything else visibly painted under its
            // letters (a picture, a background image, a panel of a contrasting
            // colour: a hero picture is usually a positioned sibling, not an
            // ancestor). Text with a shadow or an outline is left in too.
            const ts = getComputedStyle(target);
            if (parseFloat(ts.fontSize) < minFontPx) continue;
            const fill = toRgba(ts.getPropertyValue("-webkit-text-fill-color") || ts.color);
            const outlined =
              ts.textShadow !== "none" || parseFloat(ts.getPropertyValue("-webkit-text-stroke-width") || "0") > 0;
            if (fill && fill[3]! > 0 && !outlined) {
              // Background colours from the text outwards, down to the first
              // opaque one.
              const layers: number[][] = [];
              let known = true;
              let opaque = false;
              for (let a: Element | null = box; a; a = a.parentElement) {
                const s = getComputedStyle(a);
                const backdrop = s.getPropertyValue("backdrop-filter");
                const bg = toRgba(s.backgroundColor);
                if (
                  !bg ||
                  s.backgroundImage !== "none" ||
                  s.filter !== "none" ||
                  s.mixBlendMode !== "normal" ||
                  (backdrop !== "" && backdrop !== "none")
                ) {
                  known = false;
                  break;
                }
                // A ::before or ::after with a background paints between this
                // box's own background and its content.
                for (const pseudo of ["::before", "::after"]) {
                  const ps = getComputedStyle(a, pseudo);
                  if (ps.content === "none" || ps.content === "normal") continue;
                  const pb = toRgba(ps.backgroundColor);
                  if (ps.backgroundImage !== "none" || !pb || pb[3]! > 0) known = false;
                }
                if (!known) break;
                if (bg[3]! > 0) layers.push(bg);
                if (bg[3]! >= 1) {
                  opaque = true;
                  break;
                }
              }
              if (known && (opaque || whiteCanvas)) {
                // The layers painted over a white canvas.
                const under = [255, 255, 255, 1];
                for (let i = layers.length - 1; i >= 0; i--) {
                  const l = layers[i]!;
                  for (let ch = 0; ch < 3; ch++) under[ch] = l[3]! * l[ch]! + (1 - l[3]!) * under[ch]!;
                }
                if (!readable(fill, under)) {
                  // Nearly the colour of its ancestors' background. It still
                  // shows where something else is visibly painted under its
                  // letters: only the text's own line boxes count, so a dark
                  // child beside the text does not rescue it.
                  if (underlays === null) {
                    underlays = [];
                    const all = document.body ? document.body.getElementsByTagName("*") : [];
                    if (all.length > painterCap) underlaysOverCap = true;
                    else {
                      for (const el of Array.from(all)) {
                        const er = el.getBoundingClientRect();
                        if (er.width > 1 && er.height > 1) underlays.push([el, er]);
                      }
                    }
                  }
                  const letters: DOMRect[] = [];
                  for (const child of Array.from(target.childNodes)) {
                    if (child.nodeType !== Node.TEXT_NODE || !(child.nodeValue ?? "").trim()) continue;
                    const range = document.createRange();
                    range.selectNodeContents(child);
                    for (const r of Array.from(range.getClientRects())) {
                      if (r.width > 0 && r.height > 0) letters.push(r);
                    }
                  }
                  let underlaid = underlaysOverCap;
                  for (const [el, er] of underlays) {
                    if (underlaid) break;
                    // The box and its ancestors are the layers already counted.
                    if (el === box || el.contains(box)) continue;
                    // By a pixel at least: neighbours can overlap by the
                    // rounding of their boxes, as they do in WebKit.
                    let over = false;
                    for (const r of letters) {
                      if (er.right > r.left + 1 && er.left < r.right - 1 && er.bottom > r.top + 1 && er.top < r.bottom - 1) over = true;
                    }
                    if (!over) continue;
                    // A picture, a background image or a pseudo-element
                    // backdrop counts whatever its opacity: pictures fade in
                    // as they load, and one further down the page or along a
                    // carousel has often not loaded yet.
                    const es = getComputedStyle(el);
                    if (/^(img|picture|video|canvas|svg|iframe|object|embed)$/i.test(el.tagName) || es.backgroundImage !== "none") {
                      underlaid = true;
                      continue;
                    }
                    let flat = toRgba(es.backgroundColor);
                    for (const pseudo of ["::before", "::after"]) {
                      const pp = getComputedStyle(el, pseudo);
                      if (pp.content === "none" || pp.content === "normal") continue;
                      const ppb = toRgba(pp.backgroundColor);
                      if (pp.backgroundImage !== "none" || !ppb || ppb[3]! > 0) flat = null;
                    }
                    if (!flat) {
                      underlaid = true;
                      continue;
                    }
                    // A flat colour counts as far as it shows: not when hidden,
                    // and weakened by its alpha and every opacity above it.
                    const elCheck = (el as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
                    const elShown = elCheck
                      ? elCheck.call(el, {
                          checkOpacity: true,
                          opacityProperty: true,
                          checkVisibilityCSS: true,
                          visibilityProperty: true,
                        })
                      : getComputedStyle(el).visibility === "visible";
                    if (!elShown) continue;
                    let alpha = flat[3]!;
                    for (let a: Element | null = el; a; a = a.parentElement) {
                      alpha *= parseFloat(getComputedStyle(a).opacity);
                    }
                    if (alpha <= 0) continue;
                    const shown = [0, 0, 0, 1];
                    for (let ch = 0; ch < 3; ch++) shown[ch] = alpha * flat[ch]! + (1 - alpha) * under[ch]!;
                    if (readable(fill, shown)) underlaid = true;
                  }
                  if (!underlaid) continue;
                }
              }
            }
          }
          (strict ? shownText : usable).add(target);
        }

        // ── 3. Controls ───────────────────────────────────────────
        // A heading or control with no text is named by what it shows
        // instead: the alt text or aria-label of the images in it (a logo,
        // an icon), or of the element itself when it is one, such as
        // <input type="image">. Images hidden from view do not count.
        const IMAGE = 'img[alt], input[type="image"][alt], [role="img"][aria-label], svg[aria-label]';
        const [imageName] = [
          (el: Element): string => {
            const names: string[] = [];
            for (const img of el.matches(IMAGE) ? [el] : Array.from(el.querySelectorAll(IMAGE))) {
              const imgCheck = (img as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
              if (imgCheck && !imgCheck.call(img, { checkVisibilityCSS: true, visibilityProperty: true })) continue;
              const r = img.getBoundingClientRect();
              if (r.width <= 1 || r.height <= 1) continue;
              const name = ((img.getAttribute("aria-label") ?? "").trim() || img.getAttribute("alt")) ?? "";
              if (name.trim()) names.push(name.trim());
            }
            return names.join(" ").replace(/\s+/g, " ");
          },
        ];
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
          textCut: boolean;
          value: string;
          valueTotal: number;
          disabled: boolean;
          readonly: boolean;
          required: boolean;
          checked: "" | "true" | "false" | "mixed";
          pressed: "" | "true" | "false" | "mixed";
          expanded: "" | "true" | "false";
          selected: string[] | null;
          selectedTotal: number;
          options: number | null;
          editable: boolean;
        }> = [];
        let totalInteractive = 0;
        const listedInFull = new Set<Element>();
        // Redact sensitive field values before they leave the machine for the
        // LLM. The screenshot path masks password/secret/card inputs; this
        // text path must too, or a typed password/OTP/token/server-reflected
        // secret leaks even with --redact-inputs on.
        const SENSITIVE_HINT = new RegExp(sensitiveHint, "i");
        const SAFE_WORDS = new RegExp(safeWords, "gi");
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
          // See SAFE_FIELD_WORDS. A loop, not a helper function: see the
          // note on `__name` in src/core/recorder.ts.
          let namedSensitive = false;
          for (const raw of [
            el.getAttribute("name") ?? "",
            el.id ?? "",
            el.getAttribute("autocomplete") ?? "",
            placeholder,
            ariaLabel,
          ]) {
            const split = raw.replace(/([a-z])([A-Z])/g, "$1\n$2").replace(SAFE_WORDS, "");
            if (SENSITIVE_HINT.test(split.replace(/\n/g, "_")) || SENSITIVE_HINT.test(split.replace(/\n/g, ""))) {
              namedSensitive = true;
              break;
            }
          }
          const isSensitiveField = type === "password" || type === "hidden" || namedSensitive || el.hasAttribute(secretMarker);
          const isTickable = tag === "input" && (type === "checkbox" || type === "radio");
          const isMultiSelect = tag === "select" && (el as HTMLSelectElement).multiple;
          // An unticked checkbox with no `value` attribute still has the
          // value "on": that is the browser's default, not the page's data.
          const rawValue = isMultiSelect
            ? ""
            : isTickable
              ? (el.getAttribute("value") ?? "")
              : tag === "input" || tag === "select" || tag === "textarea"
                ? ((el as HTMLInputElement).value ?? "")
                : "";
          // Cut on a character boundary: never between the two halves of a
          // surrogate pair.
          const [head, ariaState] = [
            (str: string, max: number): string => {
              if (str.length <= max) return str;
              const code = str.charCodeAt(max - 1);
              return str.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
            },
            (name: string, allowed: string[]): string => {
              const v = (el.getAttribute(name) ?? "").trim().toLowerCase();
              return allowed.includes(v) ? v : "";
            },
          ];
          const box = el as HTMLInputElement;
          const checked = !isTickable
            ? ariaState("aria-checked", ["true", "false", "mixed"])
            : type === "checkbox" && box.indeterminate
              ? "mixed"
              : box.checked
                ? "true"
                : "false";
          let selected: string[] | null = null;
          let selectedTotal = 0;
          if (isMultiSelect && !isSensitiveField) {
            const chosen = Array.from((el as HTMLSelectElement).selectedOptions);
            selectedTotal = chosen.length;
            // A cut option value ends with "…", so it does not read as the
            // whole value.
            selected = chosen
              .slice(0, selectedMax)
              .map((o) => (o.value.length > valueMax ? `${head(o.value, valueMax)}…` : o.value));
          }
          // A closed <details> shows only its <summary>.
          const shownPart =
            tag === "details" && !(el as HTMLDetailsElement).open ? el.querySelector(":scope > summary") : el;
          // A row or an editable block can hold several cells or paragraphs:
          // innerText keeps them apart. A <select> is named by the option it shows, not by all of
          // them run together; which one a sensitive field shows is its value.
          const ownControl = el.matches(OWN_CONTROL);
          let fullText = (ownControl ? null : (el as HTMLElement).innerText) ?? shownPart?.textContent ?? "";
          let options: number | null = null;
          if (tag === "select") {
            const select = el as HTMLSelectElement;
            const chosen = select.selectedOptions[0];
            options = select.options.length;
            fullText = isMultiSelect || isSensitiveField || !chosen ? "" : chosen.label || chosen.text;
          }
          fullText = fullText.trim().replace(/\s+/g, " ");
          // A field shows its value or placeholder, and an input button its
          // value (or the browser's own "Submit" or "Reset"): a title there
          // is only a tooltip. Only a textarea and text-like inputs show a
          // placeholder; a date, range or checkbox input ignores it.
          const showsPlaceholder =
            tag === "textarea" || ["text", "search", "url", "tel", "email", "password", "number"].includes(type);
          const showsOwnName =
            (tag === "input" || tag === "textarea") &&
            ((showsPlaceholder && placeholder.trim() !== "") ||
              (rawValue !== "" && !["checkbox", "radio", "range", "color"].includes(type)) ||
              (tag === "input" && (type === "submit" || type === "reset")));
          // With no text, and no aria-label (which the line shows already),
          // its images or, when nothing it shows names it, its title.
          const name =
            fullText ||
            (ariaLabel.trim()
              ? ""
              : imageName(el) || (showsOwnName ? "" : (el.getAttribute("title") ?? "").trim().replace(/\s+/g, " ")));
          const shownValue = head(rawValue, valueMax);
          interactive.push({
            tag,
            id: el.id ?? "",
            type,
            role: el.getAttribute("role") ?? "",
            ariaLabel,
            placeholder,
            href,
            absHref,
            text: head(name, textMax).trimEnd(),
            textCut: name.length > textMax,
            value: isSensitiveField
              ? rawValue || (isMultiSelect && (el as HTMLSelectElement).selectedOptions.length > 0)
                ? "[redacted]"
                : ""
              : shownValue,
            valueTotal: !isSensitiveField && shownValue.length < rawValue.length ? rawValue.length : 0,
            // :disabled includes a field inside a disabled <fieldset>.
            disabled:
              el.matches(":disabled") ||
              Boolean((el as HTMLButtonElement).disabled) ||
              ariaState("aria-disabled", ["true"]) === "true",
            // readonly applies only to fields typed into.
            readonly:
              (el.hasAttribute("readonly") &&
                (tag === "textarea" ||
                  (tag === "input" &&
                    /^(text|search|url|tel|email|password|date|month|week|time|datetime-local|number)$/.test(type)))) ||
              ariaState("aria-readonly", ["true"]) === "true",
            required: el.matches(":required") || ariaState("aria-required", ["true"]) === "true",
            checked: checked as "" | "true" | "false" | "mixed",
            pressed: ariaState("aria-pressed", ["true", "false", "mixed"]) as "" | "true" | "false" | "mixed",
            // A <summary> says whether its <details> is open.
            expanded: (ariaState("aria-expanded", ["true", "false"]) ||
              (tag === "summary" ? String((el.parentElement as HTMLDetailsElement).open === true) : "")) as
              | ""
              | "true"
              | "false",
            selected,
            selectedTotal,
            options,
            editable: el.matches(EDITABLE),
          });
          // The list shows the start of a control's text; when that is all
          // of its text, the text need not be repeated below. See
          // TEXT_CONTROL for the ones whose text stays there.
          if (fullText.length <= textMax && ownControl) listedInFull.add(el);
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
        const lineOrder: Array<{ key: Element; kind: "text" | "row" | "heading" | "image" }> = [];
        const lineSeen = new Set<Element>();
        const lineHasOwnText = new Set<Element>();
        const acc = new Map<Element, { text: string; last: Element | null }>();
        let brokenImages = 0;
        for (const piece of pieces) {
          if (piece.image) {
            // Judged like text, with one difference: a broken image with an
            // empty alt has no size, however large it was meant to be, so
            // its parent's box is judged instead. One made 1 pixel or less
            // is a counter, not a picture.
            const image = piece.image;
            const box = image.getBoundingClientRect();
            const [w, h] = [image.getAttribute("width"), image.getAttribute("height")];
            if (w !== null && h !== null && parseFloat(w) <= 1 && parseFloat(h) <= 1) continue;
            const sized = box.width > 0 && box.height > 0;
            if (sized && box.width <= 1 && box.height <= 1) continue;
            const check = (image as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
            if (check && !check.call(image, { checkVisibilityCSS: true, visibilityProperty: true })) continue;
            const seen = sized ? image : piece.owner;
            if (outOfSight(seen, seen.getBoundingClientRect()) || faded(image)) continue;
            brokenImages++;
            if (brokenImages > brokenMax) continue;
            const alt = (image.getAttribute("alt") ?? "").replace(/\s+/g, " ").trim();
            const shownAlt = alt.length > altMax ? `${Array.from(alt).slice(0, altMax).join("")}…` : alt;
            acc.set(image, {
              text: shownAlt ? `[image not loaded: ${JSON.stringify(shownAlt)}]` : "[image not loaded]",
              last: null,
            });
            lineOrder.push({ key: image, kind: "image" });
            continue;
          }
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
          // A heading drawn inline or inline-block is not a block, so its
          // block is the box around it, and its words are part of that line.
          // They stay there, where the page shows them, and the heading is
          // listed as well.
          const inlineHeading = heading ? null : piece.owner.closest("h1, h2, h3, h4, h5, h6");
          const cell = heading ? null : block.closest("td, th");
          const accKey = heading ?? cell ?? block;

          if (piece.text === null) {
            for (const key of inlineHeading ? [accKey, inlineHeading] : [accKey]) {
              const entry = acc.get(key);
              if (entry) entry.text += " ";
            }
            continue;
          }
          if (!shownText.has(piece.owner)) continue;

          if (inlineHeading) {
            if (!lineSeen.has(inlineHeading)) {
              lineSeen.add(inlineHeading);
              lineOrder.push({ key: inlineHeading, kind: "heading" });
            }
            const own = acc.get(inlineHeading);
            if (own) own.text += piece.text;
            else acc.set(inlineHeading, { text: piece.text, last: block });
          }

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
        const headingItems: Array<[Element, string]> = [];
        // Each line, in page order, with how many times it appears.
        const entries: Array<{ text: string; n: number }> = [];
        const times = new Map<string, { text: string; n: number }>();
        for (const { key, kind } of lineOrder) {
          // One line for each image, also when two say the same.
          if (kind === "image") {
            entries.push({ text: acc.get(key)?.text ?? "", n: 1 });
            continue;
          }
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
            headingItems.push([key, text]);
            continue;
          }
          const known = times.get(text);
          if (known) known.n++;
          else {
            const entry = { text, n: 1 };
            times.set(text, entry);
            entries.push(entry);
          }
        }

        // A heading with no text shown in it (a logo with alt text) is named
        // by its aria-label, its images or its title.
        const named = new Set(headingItems.map(([h]) => h));
        for (const h of Array.from((scope ?? document).querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
          if (named.has(h)) continue;
          const hCheck = (h as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
          if (
            hCheck &&
            !hCheck.call(h, { checkOpacity: true, opacityProperty: true, checkVisibilityCSS: true, visibilityProperty: true })
          ) {
            continue;
          }
          const hr = h.getBoundingClientRect();
          if (hr.width <= 1 || hr.height <= 1 || outOfSight(h, hr) || faded(h)) continue;
          const hName = (
            (h.getAttribute("aria-label") ?? "").trim() ||
            imageName(h) ||
            (h.getAttribute("title") ?? "").trim()
          ).replace(/\s+/g, " ");
          if (/[\p{L}\p{N}]/u.test(hName)) headingItems.push([h, hName]);
        }
        if (headingItems.length > named.size) {
          headingItems.sort(([a], [b]) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
        }
        const headingsTotal = headingItems.length;
        const headings = headingItems
          .slice(0, headingsMax)
          .map(
            ([h, text]) =>
              `${h.tagName.toLowerCase()}: ${text.length > headingMax ? text.slice(0, headingMax - 1) + "…" : text}`,
          );

        // The same line more than once (a repeated error, two identical rows
        // in a cart, a sticky header cloned for scrolling) is listed once,
        // marked with how many times it appears: "Error: invalid (×3)".
        const lines: string[] = [];
        let shown = 0;
        let total = 0;
        let full = false;
        for (const { text, n } of entries) {
          const mark = n > 1 ? ` (×${n})` : "";
          total += (total > 0 ? 1 : 0) + text.length + mark.length;
          if (full) continue;

          let line = text.length > lineMax ? text.slice(0, lineMax - 1) + "…" : text;
          const room = maxText - shown - (lines.length > 0 ? 1 : 0) - mark.length;
          if (line.length > room) {
            full = true;
            // Too little room left for a useful fragment.
            if (room < 20) continue;
            line = line.slice(0, room - 1) + "…";
          }
          line += mark;
          shown += (lines.length > 0 ? 1 : 0) + line.length;
          lines.push(line);
        }

        // ── 6. What is not read ───────────────────────────────────
        // The walk above stays in this document: it does not enter frames
        // or shadow roots. They are counted, so the summary can say what it
        // left out instead of reading as if they were not there. A closed
        // shadow root cannot be seen from the page; a custom element that
        // still takes up room with nothing inside it that renders (only
        // whitespace, comments, script, style, template, noscript, link or
        // meta elements, and elements that do not render: hidden with
        // display:none, or left out by the shadow root, which Chromium
        // gives no computed display at all) is counted as one.
        //
        // What a part renders is measured as for text: an element with
        // display:contents has no box of its own, so it is measured by what
        // it holds (its own content and, for an open shadow root, the
        // root's content, entering display:contents children the same way)
        // and judged by the nearest ancestor that has a box, clipping
        // included. A frame's own size is its content box: a 0×0 frame
        // keeps the browser's default border.
        //
        // The walk also reads only text nodes: canvases on screen, and
        // elements on screen whose ::before or ::after shows text, are
        // counted the same way.
        const UNRENDERED = "script,style,template,noscript,link,meta";
        const [extent, onScreen] = [
          (el: Element, depth: number): DOMRect | null => {
            if (getComputedStyle(el).display !== "contents") {
              const r = el.getBoundingClientRect();
              return r.width === 0 && r.height === 0 ? null : r;
            }
            if (depth > 3) return null;
            let left = Infinity;
            let top = Infinity;
            let right = -Infinity;
            let bottom = -Infinity;
            const parts: Array<DOMRect | null> = [];
            for (const holder of [el, el.shadowRoot]) {
              if (!holder) continue;
              const range = document.createRange();
              range.selectNodeContents(holder);
              parts.push(range.getBoundingClientRect());
              for (const child of Array.from(holder.children)) {
                if (getComputedStyle(child).display === "contents") parts.push(extent(child, depth + 1));
              }
            }
            for (const p of parts) {
              if (!p || (p.width === 0 && p.height === 0)) continue;
              left = Math.min(left, p.left);
              top = Math.min(top, p.top);
              right = Math.max(right, p.right);
              bottom = Math.max(bottom, p.bottom);
            }
            return right > left || bottom > top ? new DOMRect(left, top, right - left, bottom - top) : null;
          },
          (el: Element): boolean => {
            const own = getComputedStyle(el).visibility;
            if (own === "hidden" || own === "collapse") return false;
            let box: Element | null = el;
            while (box && getComputedStyle(box).display === "contents") box = box.parentElement;
            if (!box) return false;
            const check = (box as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
            if (typeof check === "function" && !check.call(box, { checkOpacity: true, checkVisibilityCSS: true })) {
              return false;
            }
            const r = extent(el, 0);
            if (!r) return false;
            const frame = el.tagName === "IFRAME" || el.tagName === "FRAME";
            const width = frame ? el.clientWidth : r.width;
            const height = frame ? el.clientHeight : r.height;
            if (width <= 1 || height <= 1) return false;
            return !outOfSight(el, r);
          },
        ];
        const unread = { frames: 0, openShadowRoots: 0, closedHosts: 0, canvases: 0, pseudoText: 0 };
        const all = (scope ?? document).querySelectorAll("*");
        for (let i = 0; i < all.length && i < nodeCap; i++) {
          const el = all[i]!;
          const tag = el.tagName;
          if (tag === "IFRAME" || tag === "FRAME") {
            if (onScreen(el)) unread.frames++;
          } else if (el.shadowRoot) {
            if (onScreen(el)) unread.openShadowRoots++;
          } else if (tag.includes("-")) {
            let empty = true;
            for (const n of Array.from(el.childNodes)) {
              if (n.nodeType === Node.COMMENT_NODE) continue;
              if (n.nodeType === Node.TEXT_NODE && !/\S/.test(n.textContent ?? "")) continue;
              if (
                n.nodeType === Node.ELEMENT_NODE &&
                ((n as Element).matches(UNRENDERED) || /^(none)?$/.test(getComputedStyle(n as Element).display))
              ) {
                continue;
              }
              empty = false;
              break;
            }
            if (empty && onScreen(el)) unread.closedHosts++;
          } else if (tag === "CANVAS") {
            if (onScreen(el)) unread.canvases++;
          }
          // Text a ::before or ::after shows: a quoted string with a letter
          // or a digit in it, or a counter. An icon font's character (private
          // use) and an escape such as "\A" for a line break are neither. An
          // image shows none; Firefox gives the alt text of a broken one here.
          for (const pseudo of tag === "IMG" ? [] : ["::before", "::after"]) {
            const ps = getComputedStyle(el, pseudo);
            if (ps.content === "none" || ps.content === "normal" || ps.display === "none") continue;
            const quoted = ps.content.match(/"(?:[^"\\]|\\.)*"/g) ?? [];
            if (
              /\bcounters?\(/.test(ps.content) ||
              quoted.some((q) => /[\p{L}\p{N}]/u.test(q.replace(/\\[0-9a-fA-F]{1,6} ?|\\./g, "")))
            ) {
              if (onScreen(el)) unread.pseudoText++;
              break;
            }
          }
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
          brokenImages,
          unread,
        };
      },
      {
        maxEl: maxElements,
        maxText: maxTextLength,
        lineMax,
        headingMax: HEADING_MAX,
        headingsMax: HEADINGS_MAX,
        nodeCap: TEXT_NODE_CAP,
        textMax: CONTROL_TEXT_MAX,
        valueMax: CONTROL_VALUE_MAX,
        selectedMax: SELECTED_MAX,
        brokenMax: BROKEN_IMAGES_MAX,
        altMax: ALT_TEXT_MAX,
        sensitiveHint: SENSITIVE_FIELD_HINT,
        secretMarker: SECRET_FIELD_MARKER,
        safeWords: SAFE_FIELD_WORDS,
        minFontPx: MIN_FONT_PX,
        minContrast: MIN_CONTRAST,
        minChromaGap: MIN_CHROMA_GAP,
        painterCap: PAINTER_SCAN_CAP,
        minOpacity: MIN_OPACITY,
        scope: within,
      },
    );
  if (!raw || typeof raw !== "object") throw new Error("the page's content could not be read");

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

  const u = raw.unread ?? { frames: 0, openShadowRoots: 0, closedHosts: 0 };
  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const unreadParts = [
    u.frames > 0 ? plural(u.frames, "frame", "frames") : "",
    u.openShadowRoots > 0 ? plural(u.openShadowRoots, "shadow root", "shadow roots") : "",
    u.closedHosts > 0
      ? plural(u.closedHosts, "custom element", "custom elements") + " whose content cannot be read (probably a closed shadow root)"
      : "",
  ].filter(Boolean);
  const notReadLines = [
    unreadParts.length ? `The headings, controls and text inside ${unreadParts.join(", ")} are not in this summary.` : "",
    (u.canvases ?? 0) > 0
      ? `What is drawn on ${plural(u.canvases ?? 0, "canvas", "canvases")} is not in this summary.`
      : "",
    (u.pseudoText ?? 0) > 0
      ? `The ::before/::after text of ${plural(u.pseudoText ?? 0, "element", "elements")} is not in this summary.`
      : "",
  ].filter(Boolean);
  const notRead = notReadLines.length ? `[Not Read]\n${notReadLines.join("\n")}` : "";

  const countLabel =
    total === 0
      ? unreadParts.length
        ? "none outside the parts listed under [Not Read]"
        : "none"
      : controls.length < total
        ? `showing first ${controls.length} of ${total}`
        : String(total);
  const interactiveSection = [
    `[Interactive Elements] (${countLabel})`,
    ...controls.map((c) => formatControl(c, url)),
  ].join("\n");

  const textLines = [...lines];
  if (raw.brokenImages > BROKEN_IMAGES_MAX) {
    textLines.push(
      `(${raw.brokenImages.toLocaleString("en-US")} images did not load; the first ${BROKEN_IMAGES_MAX} are listed)`,
    );
  }
  if (raw.textCapped || raw.textTotal > raw.textShown) {
    const of = raw.textCapped
      ? `more than ${raw.textTotal.toLocaleString("en-US")}`
      : raw.textTotal.toLocaleString("en-US");
    textLines.push(`(truncated: showing ${raw.textShown.toLocaleString("en-US")} of ${of} characters)`);
  }
  const textContent = textLines.join("\n");

  const outline = [headingSection, withoutControls ? "" : interactiveSection, notRead].filter(Boolean).join("\n\n");
  const elements = [outline, textContent && `[Visible Text]\n${textContent}`].filter(Boolean).join("\n\n");

  return {
    url,
    title: collapse(String(raw.title ?? "")),
    elements,
    outline,
    headings,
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
    c.readonly ? " [readonly]" : "",
    c.required ? " [required]" : "",
    c.checked === "true"
      ? " [checked]"
      : c.checked === "false"
        ? " [unchecked]"
        : c.checked === "mixed"
          ? " [mixed]"
          : "",
    c.pressed === "true"
      ? " [pressed]"
      : c.pressed === "false"
        ? " [not pressed]"
        : c.pressed === "mixed"
          ? " [pressed: mixed]"
          : "",
    c.expanded === "true" ? " [expanded]" : c.expanded === "false" ? " [collapsed]" : "",
    c.editable ? " [editable]" : "",
    ">",
    c.text ? ` ${quote(c.textCut ? `${c.text}…` : c.text)}` : "",
    c.value ? ` value=${quote(c.valueTotal > 0 ? `${c.value}…` : c.value)}` : "",
    c.value && c.valueTotal > 0 ? ` (${c.valueTotal} characters)` : "",
    Array.isArray(c.selected) ? ` selected=[${c.selected.map((v) => quote(String(v))).join(", ")}]` : "",
    Array.isArray(c.selected) && c.selectedTotal > c.selected.length ? ` (${c.selectedTotal} selected)` : "",
    typeof c.options === "number" ? ` options: ${c.options}` : "",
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
