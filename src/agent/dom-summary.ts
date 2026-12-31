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

import type { ElementHandle, Frame, Page } from "playwright";
import { ERROR_DOCUMENT } from "../core/browser/browser-name.js";
import { withinReadLimit } from "../core/page-read-limit.js";
import { shownName } from "../core/refs/mask.js";
import { CONTROL_ROLES } from "../core/refs/snapshot.js";
import { redactUrl } from "../core/url-redaction.js";
import { withoutFragment } from "../core/without-fragment.js";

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
   * The smallest text under `SMALL_TEXT_PX` and the faintest under what WCAG
   * AA asks for, measured on the page itself, not in its frames. The results
   * have it at the end of `dom.summary`. Absent when there is neither.
   */
  legibility?: string;
  /**
   * The headings listed under `[Headings]`, in page order: visible `h1`–`h6`
   * only, at most 20, each as `"<tag>: <text>"`. The `see`, `act` and
   * `extract` results return this as `dom.headings`, so the list always
   * agrees with the summary. The headings in a frame are in the frame's own
   * section, not here. Always set by `extractDomSummary`; optional so
   * a summary built by hand (for `formatDomSummary`) need not carry it.
   */
  headings?: string[];
  /** Origins of other sites, whose frames hold a part of the summary. */
  frames?: string[];
  /**
   * Visible, usable interactive elements on the page, those in its frames
   * included. The list shows the first `maxElements` of them and says when
   * there are more.
   */
  totalInteractive: number;
  /**
   * Visible text, one block per line (a table row is one line, cells
   * separated by ` | `). Ends with a `(truncated: …)` line when text was cut.
   */
  textContent: string;
}

/** The summary as the results of `see`, `act` and `extract` have it. */
export interface DomResult {
  /** Visible, usable controls, those in frames included. */
  interactive_count: number;
  /** Visible `h1`–`h6` headings of the page itself in page order, at most 20, each `"<tag>: <text>"`: the summary's `[Headings]` list. */
  headings: string[];
  /** Headings and controls (links as absolute addresses, credentials redacted), then those of each frame, then the smallest and the faintest text when it is hard to read. */
  summary: string;
  /** Visible text, one block per line, then that of each frame; a "(truncated: …)" line says where it was cut. */
  text_excerpt?: string;
  /** Origins of other sites, whose frames hold a part of `summary` or `text_excerpt`. */
  frames?: string[];
}

export function domResult(summary: DomSummary): DomResult {
  return {
    interactive_count: summary.totalInteractive,
    headings: summary.headings ?? [],
    summary: [summary.outline, summary.legibility].filter(Boolean).join("\n\n"),
    text_excerpt: summary.textContent || undefined,
    ...(summary.frames ? { frames: summary.frames } : {}),
  };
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

/** Text smaller than this (CSS px) is named as small in the results. */
const SMALL_TEXT_PX = 12;
/** How many faint texts are looked at, the faintest first, for one that nothing else is painted near. */
const FAINT_LOOKED_AT = 20;

/** A control as collected in the page, before formatting. */
interface RawControl {
  tag: string;
  id: string;
  type: string;
  role: string;
  ariaLabel: string;
  /** What names a field besides those two: its `<label>`, or what `aria-labelledby` names. "…" stands for what another field in it holds. */
  label?: string;
  /** True when `label` holds only its start. */
  labelCut?: boolean;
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
 * summary, in screenshots (src/core/recorder.ts), and in the reply and the
 * saved test of an `act` call (src/core/codegen/run-trace.ts). Passed into
 * the page as a string, so every reader of field values uses one list.
 *
 * It covers every name the screenshot masking matched before the two
 * shared it (`cc_number`, `aws_secret`, ...), except a bare "pin" inside
 * another word ("shipping", "spinner", "pincode" as a postal code): "pin"
 * counts as a word of its own, including in camelCase names such as
 * `userPin`, which readers split at each lowercase-to-uppercase step.
 */
export const SENSITIVE_FIELD_HINT =
  "pass|pwd|otp|2fa|mfa|cvc|cvv|card|cc[-_]?num|ssn|secret|token|auth|session|(?:^|[^a-z])pin(?:[^a-z]|$)|bearer|csrf|xsrf|credential|security[-_]?code|account[-_]?number|api[-_]?key|access[-_]?key|aws[-_]?(?:access|secret)|private[-_]?key|recovery[-_]?code|backup[-_]?code|social[-_]?security|one[-_]?time[-_]?(?:code|pass|pin)|verif[a-z]*[-_]?(?:code|number)|confirmation[-_]?code|digit[-_]?code|(?:^|_)cc-(?:exp|csc)|(?:^|[^a-z])iban";

/**
 * Words that contain one of the terms above and name nothing secret:
 * "author" holds "auth", "passenger" and "compass" hold "pass", "discard"
 * holds "card". Readers take them out of a name before they look for the
 * terms, so `article_author` is shown and `author_token` is not. Only as
 * words of their own: next to another letter ("encompass") they stay.
 *
 * Every reader takes white space for `_`, so that "Security code" is
 * `Security_code`, and looks at a name twice: split at each
 * lowercase-to-uppercase step (`userPin` as `user_Pin`) and as it is written.
 */
export const SAFE_FIELD_WORDS = "(?<![a-z])(?:authors?|passengers?|discard|compass)(?![a-z])";

/**
 * What every reader of field values is given, in the page. The label of a
 * field is the text of the `<label>` elements it belongs to and of what its
 * `aria-labelledby` names. It counts only for `labelled`, the fields that take
 * typed or chosen text: "Save this card" beside a checkbox hides nothing. Text
 * inside `notWords` is not part of it: the options of a list are what the
 * field can hold, not what it is called. `labelMax` characters of each are read.
 */
export const FIELD_TERMS = {
  hint: SENSITIVE_FIELD_HINT,
  safeWords: SAFE_FIELD_WORDS,
  secretMarker: SECRET_FIELD_MARKER,
  labelled: `select, textarea, input:not(${["file", "checkbox", "radio", "submit", "button", "reset", "image", "hidden", "range", "color"].map((type) => `[type="${type}"]`).join(", ")})`,
  notWords: "select, textarea, datalist, script, style, noscript, template",
  /** Fields that add no value to the name of a label they are in. */
  wordless: ["checkbox", "radio", "submit", "button", "reset", "image", "hidden"].map((type) => `input[type="${type}"]`).join(", "),
  labelMax: 200,
};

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
  unread: Unread;
  /** This is the browser's own page for one that did not load. */
  errorPage?: boolean;
  /** For each frame asked about, where among the page's elements it is; null when it is not shown. */
  framePlaces?: Array<number | null>;
  /** The smallest text that is under `SMALL_TEXT_PX`. */
  small?: { px: number; words: string } | null;
  /** The faintest text whose contrast (WCAG ratio) is under the `needs` of WCAG AA for its size. */
  faint?: { contrast: number; needs: number; words: string } | null;
}

interface Unread {
  frames: number;
  closedHosts: number;
  /** Canvases: what is drawn on them is not text. */
  canvases?: number;
  /** Elements whose ::before or ::after shows letters or numbers. */
  pseudoText?: number;
}

/** Most frames read for one summary. */
const FRAMES_MAX = 10;
/** How long one frame may take to answer, and all of them together. */
const FRAME_LIMIT_MS = 2_000;
const FRAMES_LIMIT_MS = 4_000;
/**
 * What the frames may show together however full the page is: this many
 * controls, and this many characters of text. They get what the page left of
 * its limits when that is more.
 */
const FRAMES_CONTROLS_MIN = 10;
const FRAMES_TEXT_MIN = 200;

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
  const read = (of: Page | Frame, part: ReadPart): Promise<RawSummary | null> =>
    of.evaluate(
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
        smallPx,
        faintMax,
        textMax,
        valueMax,
        selectedMax,
        brokenMax,
        altMax,
        fieldTerms,
        errorDocument,
        scope,
        frames,
      }) => {
        const root = scope ?? document.body;
        const SKIP = "script,style,noscript,template,textarea,select,datalist,svg title,svg desc";

        // ── 0. The tree as it is rendered ─────────────────────────
        // What an element with an open shadow root shows is the root's
        // content, and what its own children show stands where the root has a
        // <slot> for them. `up` and `kidsOf` go through both; without shadow
        // roots they are the document's own parents and children.
        const shadows: ShadowRoot[] = scope?.shadowRoot ? [scope.shadowRoot] : [];
        const elements: Element[] = [];
        const place = new Map<Element, number>();
        const [up, kidsOf] = [
          (n: Node): Element | null =>
            (n as Element | Text).assignedSlot ?? n.parentElement ?? (n.parentNode as ShadowRoot | null)?.host ?? null,
          (n: Node): ArrayLike<Node> => {
            const shadow = (n as Element).shadowRoot;
            if (shadow) return shadow.childNodes;
            const given = n.nodeName === "SLOT" ? (n as HTMLSlotElement).assignedNodes() : [];
            return given.length > 0 ? given : n.childNodes;
          },
        ];
        const [closest, inside, every, textThrough] = [
          (el: Element, selector: string): Element | null => {
            if (shadows.length === 0) return el.closest(selector);
            for (let a: Element | null = el; a; a = up(a)) if (a.matches(selector)) return a;
            return null;
          },
          // In the order of the page.
          (el: Element, selector: string): Element[] => {
            if (shadows.length === 0) return Array.from(el.querySelectorAll(selector));
            const found: Element[] = [];
            const stack = Array.from(kidsOf(el)).reverse();
            for (let n = stack.pop(); n; n = stack.pop()) {
              if (n.nodeType !== Node.ELEMENT_NODE) continue;
              if ((n as Element).matches(selector)) found.push(n as Element);
              stack.push(...Array.from(kidsOf(n)).reverse());
            }
            return found;
          },
          (selector: string): Element[] => {
            const found = [scope ?? document, ...shadows].flatMap((r) => Array.from(r.querySelectorAll(selector)));
            return shadows.length === 0 ? found : found.sort((a, b) => (place.get(a) ?? 1e9) - (place.get(b) ?? 1e9));
          },
          // Null when what the element shows is all its own.
          (el: Element): string | null => {
            if (shadows.length === 0) return null;
            if (![el, ...Array.from(el.querySelectorAll("*"))].some((e) => e.shadowRoot || e.tagName === "SLOT")) return null;
            const words: string[] = [];
            const stack: Node[] = [el];
            for (let n = stack.pop(); n; n = stack.pop()) {
              if (n.nodeType === Node.TEXT_NODE) words.push(n.nodeValue ?? "");
              else if (n.nodeType === Node.ELEMENT_NODE && !(n as Element).matches("script, style, noscript, template")) {
                stack.push(...Array.from(kidsOf(n)).reverse());
              }
            }
            return words.join("");
          },
        ];

        // ── 1. Text nodes, in the order of the page ───────────────
        // A null text is a separator (a <br> or whitespace between inline
        // elements): it adds a space to whatever line it falls in. An image
        // whose file did not load is noted at its place, to get a line there.
        const pieces: Array<{ owner: Element; text: string | null; image?: HTMLImageElement }> = [];
        const owners = new Set<Element>();
        let textNodes = 0;
        let capped = false;
        if (root) {
          const stack = Array.from(kidsOf(root)).reverse();
          for (let n = stack.pop(); n; n = stack.pop()) {
            const owner = up(n);
            if (n.nodeType === Node.ELEMENT_NODE) {
              const el = n as Element;
              place.set(el, elements.length);
              elements.push(el);
              if (el.shadowRoot) shadows.push(el.shadowRoot);
              const kids = kidsOf(el);
              for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]!);
              if (el.tagName === "BR" && owner) pieces.push({ owner, text: null });
              // Finished loading with nothing to draw. One that never had an
              // address (a lazy-loading script fills it in later) is also
              // "complete", but nothing failed.
              if (el.tagName === "IMG" && owner) {
                const image = el as HTMLImageElement;
                if (image.complete && image.naturalWidth === 0 && (image.currentSrc || image.hasAttribute("src"))) {
                  pieces.push({ owner, text: null, image });
                }
              }
              continue;
            }
            if (n.nodeType !== Node.TEXT_NODE || !owner || owner.closest(SKIP)) continue;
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
        const controls = every(CONTROL);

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
              a = up(a)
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
            for (let a: Element | null = box; a; a = up(a)) {
              const s = getComputedStyle(a);
              // display:contents has no box for its opacity to apply to.
              if (s.display !== "contents") alpha *= parseFloat(s.opacity);
            }
            return alpha < minOpacity;
          },
        ];

        // Where an element shows: its box. One with display:contents (a
        // <slot> is one) has none, and is measured by what it holds.
        const [extent] = [
          (el: Element, depth: number): DOMRect | null => {
            if (getComputedStyle(el).display !== "contents") {
              const r = el.getBoundingClientRect();
              return r.width === 0 && r.height === 0 ? null : r;
            }
            if (depth > 10) return null;
            let left = Infinity;
            let top = Infinity;
            let right = -Infinity;
            let bottom = -Infinity;
            for (const child of Array.from(kidsOf(el))) {
              let r: DOMRect | null = null;
              if (child.nodeType === Node.ELEMENT_NODE) r = extent(child as Element, depth + 1);
              else if (child.nodeType === Node.TEXT_NODE) {
                const range = document.createRange();
                range.selectNode(child);
                r = range.getBoundingClientRect();
              }
              if (!r || (r.width === 0 && r.height === 0)) continue;
              left = Math.min(left, r.left);
              top = Math.min(top, r.top);
              right = Math.max(right, r.right);
              bottom = Math.max(bottom, r.bottom);
            }
            return right > left || bottom > top ? new DOMRect(left, top, right - left, bottom - top) : null;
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
        const [paintersOf, lettersOf] = [
          (): Array<[Element, DOMRect]> => {
            if (underlays !== null) return underlays;
            const boxes: Array<[Element, DOMRect]> = [];
            const all = [document.body, ...shadows].flatMap((r) => Array.from(r ? r.querySelectorAll("*") : []));
            if (all.length > painterCap) underlaysOverCap = true;
            else {
              for (const el of all) {
                const er = el.getBoundingClientRect();
                if (er.width > 1 && er.height > 1) boxes.push([el, er]);
              }
            }
            return (underlays = boxes);
          },
          // The line boxes of an element's own text.
          (el: Element): DOMRect[] => {
            const letters: DOMRect[] = [];
            for (const child of Array.from(kidsOf(el))) {
              if (child.nodeType !== Node.TEXT_NODE || !(child.nodeValue ?? "").trim()) continue;
              const range = document.createRange();
              range.selectNodeContents(child);
              for (const r of Array.from(range.getClientRects())) {
                if (r.width > 0 && r.height > 0) letters.push(r);
              }
            }
            return letters;
          },
        ];
        // Shown text that is small, or of little contrast with the backgrounds
        // it is in; 0 for a contrast that is not known.
        const looks: Array<{ at: Element; box: Element; px: number; contrast: number; needs: number }> = [];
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
        // Helpers, held in an array so that no name is bound to them (see
        // the note at the top of this callback). toRgba reads any computed
        // colour, oklch() and color() included, as [r, g, b, alpha] through a
        // 1×1 canvas that is never attached to the page; null when it cannot.
        // painted gives a colour painted over an opaque one, and that one, in
        // CIE XYZ, and ratio the WCAG luminance ratio of two such. readable
        // says whether the first can be told apart from the second: by that
        // ratio, or failing that by hue and saturation (a*, b* in CIELAB).
        let probe: CanvasRenderingContext2D | null | undefined;
        // Linear sRGB to CIE XYZ (D65); the middle row is luminance.
        const XYZ = [
          [0.4124, 0.3576, 0.1805],
          [0.2126, 0.7152, 0.0722],
          [0.0193, 0.1192, 0.9505],
        ];
        const WHITE = [0.95047, 1, 1.08883];
        const [toRgba, painted, ratio, readable] = [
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
          (fg: number[], bg: number[]): number[][] => {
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
            return xyz;
          },
          (xyz: number[][]): number => {
            const [y0, y1] = [xyz[0]![1]!, xyz[1]![1]!];
            return (Math.max(y0, y1) + 0.05) / (Math.min(y0, y1) + 0.05);
          },
          (fg: number[], bg: number[]): boolean => {
            const xyz = painted(fg, bg);
            if (ratio(xyz) >= minContrast) return true;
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
          if (!strict && closest(target, "[inert]")) continue;
          const ownVisibility = getComputedStyle(target).visibility;
          if (ownVisibility === "hidden" || ownVisibility === "collapse") continue;
          // display:contents has no box of its own: judge it by the nearest
          // ancestor that has one, and measure its contents.
          let box: Element | null = target;
          while (box && getComputedStyle(box).display === "contents") box = up(box);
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

          const rect = extent(target, 0);
          if (!rect) continue;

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
            const px = parseFloat(ts.fontSize);
            if (px < minFontPx) continue;
            let contrast = 0;
            const fill = toRgba(ts.getPropertyValue("-webkit-text-fill-color") || ts.color);
            const outlined =
              ts.textShadow !== "none" || parseFloat(ts.getPropertyValue("-webkit-text-stroke-width") || "0") > 0;
            if (fill && fill[3]! > 0 && !outlined) {
              // Background colours from the text outwards, down to the first
              // opaque one.
              const layers: number[][] = [];
              let known = true;
              let opaque = false;
              // How much of the text's colour shows; NaN when a background
              // fades with it, so that their contrast is another.
              let strength = 1;
              for (let a: Element | null = box; a; a = up(a)) {
                const s = getComputedStyle(a);
                // Without a box of its own it paints and fades nothing.
                const boxless = s.display === "contents";
                const backdrop = s.getPropertyValue("backdrop-filter");
                const bg = boxless ? [0, 0, 0, 0] : toRgba(s.backgroundColor);
                if (
                  !bg ||
                  (!boxless &&
                    (s.backgroundImage !== "none" ||
                      s.filter !== "none" ||
                      s.mixBlendMode !== "normal" ||
                      (backdrop !== "" && backdrop !== "none")))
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
                const opacity = boxless ? 1 : parseFloat(s.opacity);
                if (opacity < 1) strength = layers.length > 0 ? NaN : strength * opacity;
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
                // In an SVG, shapes are behind the text, and its colour is `fill`.
                if (strength > 0 && !closest(target, "svg")) contrast = ratio(painted([fill[0]!, fill[1]!, fill[2]!, fill[3]! * strength], under));
                if (!readable(fill, under)) {
                  // Nearly the colour of its ancestors' background. It still
                  // shows where something else is visibly painted under its
                  // letters: only the text's own line boxes count, so a dark
                  // child beside the text does not rescue it.
                  const painters = paintersOf();
                  const letters = lettersOf(target);
                  const around = new Set<Element>();
                  for (let a: Element | null = box; a; a = up(a)) around.add(a);
                  let underlaid = underlaysOverCap;
                  for (const [el, er] of painters) {
                    if (underlaid) break;
                    // The box and its ancestors are the layers already counted.
                    if (around.has(el)) continue;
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
                    for (let a: Element | null = el; a; a = up(a)) {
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
            const needs = px >= 24 || (px >= 18.66 && Number(ts.fontWeight) >= 700) ? 3 : 4.5;
            if (px < smallPx || (contrast > 0 && contrast < needs)) looks.push({ at: target, box, px, contrast, needs });
          }
          (strict ? shownText : usable).add(target);
        }

        // Of what is hard to read, the smallest and the faintest. Left out: a
        // mark or two, footnote numbers, and what WCAG makes no demand on (a
        // control that is off, decoration). A contrast counts only where
        // nothing but the backgrounds around the text is painted near it.
        let small: { px: number; words: string } | null = null;
        let faint: { contrast: number; needs: number; words: string } | null = null;
        // Where each ::before or ::after that is positioned paints, which can
        // be outside its element. Null for one whose place is not plain to
        // see: something around it is moved or scaled, or may be what its
        // place counts from.
        let loose: Array<DOMRect | null> | null = null;
        const settled = new Map<Element, boolean>();
        const [isSettled, loosePaint, wordsOf, linesSeen, alone] = [
          (el: Element): boolean => {
            const known = settled.get(el);
            if (known !== undefined) return known;
            const s = getComputedStyle(el);
            const none = [s.transform, s.translate, s.rotate, s.scale, s.filter, s.getPropertyValue("backdrop-filter"), s.perspective, s.contain];
            const own = none.every((v) => (v || "none") === "none") && (s.willChange || "auto") === "auto" && (s.containerType || "normal") === "normal";
            const above = up(el);
            const answer = own && (!above || isSettled(above));
            settled.set(el, answer);
            return answer;
          },
          (): Array<DOMRect | null> => {
            if (loose !== null) return loose;
            // Not every element of a page this large was looked at.
            if (capped || elements.length > painterCap) return (loose = [null]);
            const found: Array<DOMRect | null> = [];
            for (const el of elements) {
              for (const part of ["::before", "::after"]) {
                const s = getComputedStyle(el, part);
                if (s.content === "none" || s.content === "normal" || !/^(absolute|fixed)$/.test(s.position)) continue;
                if (s.display === "none" || s.visibility !== "visible" || parseFloat(s.opacity) === 0) continue;
                if (s.backgroundImage === "none" && (toRgba(s.backgroundColor)?.[3] ?? 1) === 0) continue;
                // One of an element without a box is shown when what is around that is.
                let host: Element | null = el;
                while (host && getComputedStyle(host).display === "contents") host = up(host);
                const hostCheck = (host as (Element & { checkVisibility?: (o: object) => boolean }) | null)?.checkVisibility;
                if (hostCheck && !hostCheck.call(host, { checkOpacity: true, opacityProperty: true, checkVisibilityCSS: true, visibilityProperty: true })) continue;
                const [left = 0, top = 0, width = 0, height = 0, ox = 0, oy = 0] = [s.left, s.top, s.width, s.height, ...s.transformOrigin.split(" ")].map((n) => parseFloat(n));
                const moved = [s.translate, s.rotate, s.scale].some((m) => (m || "none") !== "none");
                if (moved || !isSettled(el) || ![left, top, width, height, ox, oy].every((n) => Number.isFinite(n))) {
                  found.push(null);
                  continue;
                }
                let from: Element | null = s.position === "fixed" ? null : el;
                while (from && getComputedStyle(from).position === "static") from = up(from);
                const r = from?.getBoundingClientRect();
                const at = r
                  ? [r.left + from!.clientLeft - from!.scrollLeft, r.top + from!.clientTop - from!.scrollTop]
                  : s.position === "fixed"
                    ? [0, 0]
                    : [-scrollX, -scrollY];
                const m = new DOMMatrix(s.transform === "none" ? "" : s.transform);
                const corners = [[0, 0], [width, 0], [0, height], [width, height]].map(([x = 0, y = 0]) => m.transformPoint(new DOMPoint(x - ox, y - oy)));
                const [xs, ys] = [corners.map((c) => c.x + ox), corners.map((c) => c.y + oy)];
                const [x, y] = [Math.min(...xs), Math.min(...ys)];
                const [toX, toY] = [at[0]! + left + (parseFloat(s.marginLeft) || 0), at[1]! + top + (parseFloat(s.marginTop) || 0)];
                found.push(new DOMRect(toX + x, toY + y, Math.max(...xs) - x, Math.max(...ys) - y));
              }
            }
            return (loose = found);
          },
          (el: Element): string => {
            if (closest(el, `sup, sub, :disabled, [aria-disabled="true"], [aria-hidden="true"], ${EDITABLE}`)) return "";
            const own = Array.from(kidsOf(el)).map((n) => (n.nodeType === Node.TEXT_NODE ? (n.nodeValue ?? "") : ""));
            const words = own.join(" ").replace(/\s+/g, " ").trim();
            return (words.match(/[\p{L}\p{N}]/gu) ?? []).length > 2 ? words.slice(0, textMax * 2) : "";
          },
          // The lines that can be seen: a word that is swapped for a picture
          // is moved out of its box, past the page's edge or where it is cut.
          (el: Element, box: Element): DOMRect[] => lettersOf(el).filter((l) => !outOfSight(box, l)),
          (el: Element, box: Element): boolean => {
            const painters = paintersOf();
            // The backgrounds counted for it, which are under the words only
            // where the words have not run out of them. That of the page
            // itself is everywhere.
            const under: DOMRect[] = [];
            for (let a: Element | null = box; a && a !== document.body && a !== document.documentElement; a = up(a)) {
              const s = getComputedStyle(a);
              const alpha = s.display === "contents" ? 0 : (toRgba(s.backgroundColor)?.[3] ?? 0);
              if (alpha > 0) under.push(a.getBoundingClientRect());
              if (alpha >= 1) break;
            }
            const letters = linesSeen(el, box).filter((l) =>
              under.every((r) => r.right > l.left + 1 && r.left < l.right - 1 && r.bottom > l.top + 1 && r.top < l.bottom - 1),
            );
            if (letters.length === 0) return false;
            const around = new Set<Element>();
            for (let a: Element | null = box; a; a = up(a)) around.add(a);
            if (underlaysOverCap) return false;
            if (loosePaint().some((r) => r === null || letters.some((l) => r.right > l.left + 1 && r.left < l.right - 1 && r.bottom > l.top + 1 && r.top < l.bottom - 1))) return false;
            return !painters.some(([other, r]) => {
              if (around.has(other)) return false;
              if (!letters.some((l) => r.right > l.left + 1 && r.left < l.right - 1 && r.bottom > l.top + 1 && r.top < l.bottom - 1)) return false;
              // A menu or a dialog that is not open is there with its box too.
              const otherCheck = (other as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
              if (otherCheck && !otherCheck.call(other, { checkOpacity: true, opacityProperty: true, checkVisibilityCSS: true, visibilityProperty: true })) return false;
              if (/^(img|picture|video|canvas|svg|iframe|object|embed)$/i.test(other.tagName)) return true;
              return [null, "::before", "::after"].some((part) => {
                const s = getComputedStyle(other, part);
                if (part && (s.content === "none" || s.content === "normal")) return false;
                return s.backgroundImage !== "none" || (toRgba(s.backgroundColor)?.[3] ?? 1) > 0;
              });
            });
          },
        ];
        // The words on a button have the browser's own size unless the page
        // sets one, and in WebKit on a Mac that is 11 px.
        for (const { at, box, px } of looks.filter((l) => l.px < smallPx && !closest(l.at, "button")).sort((a, b) => a.px - b.px)) {
          const words = wordsOf(at);
          if (!words || linesSeen(at, box).length === 0) continue;
          small = { px, words };
          break;
        }
        for (const { at, box, contrast, needs } of looks.filter((l) => l.contrast > 0 && l.contrast < l.needs).sort((a, b) => a.contrast - b.contrast).slice(0, faintMax)) {
          const words = wordsOf(at);
          if (!words || !alone(at, box)) continue;
          faint = { contrast, needs, words };
          break;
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
            for (const img of el.matches(IMAGE) ? [el] : inside(el, IMAGE)) {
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
        // What a label says, by the rules of an accessible name, which
        // `refs` has from Playwright: hidden parts say nothing, and a field
        // in it is "…" when it holds something, never what it holds. `own`
        // is the field the label is of.
        const [spoken]: [(node: Node, own: Element, first?: boolean) => string] = [
          (node, own, first = false) => {
            if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
            if (!(node instanceof Element) || node === own) return "";
            if (node.matches("input, textarea, select, [contenteditable], [role='textbox']")) {
              if (node.matches(fieldTerms.wordless)) return "";
              const held = node.matches("input, textarea, select") ? (node as HTMLInputElement).value : node.textContent;
              return held?.trim() ? " … " : "";
            }
            if (node.matches(fieldTerms.notWords)) return "";
            const check = (node as Element & { checkVisibility?: (o: object) => boolean }).checkVisibility;
            if (!first && (node.getAttribute("aria-hidden") === "true" || (check && !check.call(node, { checkVisibilityCSS: true })))) return "";
            const given = (node.getAttribute("aria-label") ?? "").trim() || (node.matches("img") ? (node.getAttribute("alt") ?? "") : "");
            const said = given || Array.from(node.childNodes, (child) => spoken(child, own)).join("");
            return first || getComputedStyle(node).display.startsWith("inline") ? said : ` ${said} `;
          },
        ];
        const interactive: Array<{
          tag: string;
          id: string;
          type: string;
          role: string;
          ariaLabel: string;
          label: string;
          labelCut: boolean;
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
        const SENSITIVE_HINT = new RegExp(fieldTerms.hint, "i");
        const SAFE_WORDS = new RegExp(fieldTerms.safeWords, "gi");
        // The `<label>` elements of each field, found in one pass when the
        // first one is needed: `labels` of a field looks through the whole
        // page each time.
        let labelsOf: Map<Element, Element[]> | null = null;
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
          // See SAFE_FIELD_WORDS and FIELD_TERMS. Loops, not helper
          // functions: see the note on `__name` in src/core/recorder.ts.
          let label = "";
          if (!labelsOf) {
            labelsOf = new Map();
            for (const tree of new Set([(scope?.getRootNode() ?? document) as ParentNode, ...shadows])) {
              for (const one of Array.from(tree.querySelectorAll("label"))) {
                if (one.control) labelsOf.set(one.control, [...(labelsOf.get(one.control) ?? []), one]);
              }
            }
          }
          const labels = labelsOf.get(el) ?? [];
          const namedBy = el.ariaLabelledByElements ?? [];
          if (el.matches(fieldTerms.labelled)) {
            for (const by of [...labels, ...namedBy]) {
              const end = label.length + fieldTerms.labelMax;
              const texts = document.createTreeWalker(by, NodeFilter.SHOW_TEXT);
              while (label.length < end && texts.nextNode()) {
                if (!texts.currentNode.parentElement?.closest(fieldTerms.notWords)) label += (texts.currentNode.nodeValue ?? "").replace(/\s+/g, " ");
              }
              label += " ";
            }
          }
          let spokenLabel = namedBy.map((by) => (by === el ? ariaLabel : spoken(by, el, true))).join(" ").trim();
          if (!spokenLabel && !ariaLabel.trim()) spokenLabel = labels.map((by) => spoken(by, el, true)).join(" ").trim();
          let namedSensitive = false;
          for (const raw of [
            el.getAttribute("name") ?? "",
            el.id ?? "",
            el.getAttribute("autocomplete") ?? "",
            placeholder,
            ariaLabel,
            label,
          ]) {
            const split = raw.replace(/\s+/g, "_").replace(/([a-z])([A-Z])/g, "$1\n$2").replace(SAFE_WORDS, "");
            if (SENSITIVE_HINT.test(split.replace(/\n/g, "_")) || SENSITIVE_HINT.test(split.replace(/\n/g, ""))) {
              namedSensitive = true;
              break;
            }
          }
          const isSensitiveField = type === "password" || type === "hidden" || namedSensitive || el.hasAttribute(fieldTerms.secretMarker);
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
          let fullText =
            (shownPart && textThrough(shownPart)) ??
            (ownControl ? null : (el as HTMLElement).innerText) ??
            shownPart?.textContent ??
            "";
          let options: number | null = null;
          if (tag === "select") {
            const select = el as HTMLSelectElement;
            const chosen = select.selectedOptions[0];
            options = select.options.length;
            fullText = isMultiSelect || isSensitiveField || !chosen ? "" : chosen.label || chosen.text;
          }
          // The text in a <textarea> is the value it began with.
          if (tag === "textarea" && isSensitiveField) fullText = "";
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
            // What has a text of its own is known by that.
            label: fullText && !el.matches(`input, select, textarea, ${EDITABLE}`) ? "" : head(spokenLabel.replace(/\s+/g, " "), fieldTerms.labelMax),
            labelCut: spokenLabel.replace(/\s+/g, " ").length > fieldTerms.labelMax,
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
            for (let a: Element | null = piece.owner; a && a !== root; a = up(a)) {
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

          const heading = closest(block, "h1, h2, h3, h4, h5, h6");
          // A heading drawn inline or inline-block is not a block, so its
          // block is the box around it, and its words are part of that line.
          // They stay there, where the page shows them, and the heading is
          // listed as well.
          const inlineHeading = heading ? null : closest(piece.owner, "h1, h2, h3, h4, h5, h6");
          const cell = heading ? null : closest(block, "td, th");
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
          const control = closest(piece.owner, CONTROL);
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
        for (const h of every("h1, h2, h3, h4, h5, h6")) {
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
          headingItems.sort(([a], [b]) =>
            shadows.length > 0
              ? (place.get(a) ?? 1e9) - (place.get(b) ?? 1e9)
              : a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING
                ? -1
                : 1,
          );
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
        // The walk above stays in this document: a frame is read on its own,
        // by the caller, which gives those it can read in `frames`. The others
        // are counted, so the summary can say what it left out instead of
        // reading as if they were not there. A closed
        // shadow root cannot be seen from the page; a custom element that
        // still takes up room with nothing inside it that renders (only
        // whitespace, comments, script, style, template, noscript, link or
        // meta elements, and elements that do not render: hidden with
        // display:none, or left out by the shadow root, which Chromium
        // gives no computed display at all) is counted as one.
        //
        // A frame's own size is its content box: a 0×0 frame keeps the
        // browser's default border.
        //
        // The walk also reads only text nodes: canvases on screen, and
        // elements on screen whose ::before or ::after shows text, are
        // counted the same way.
        const UNRENDERED = "script,style,template,noscript,link,meta";
        const [onScreen] = [
          (el: Element): boolean => {
            const own = getComputedStyle(el).visibility;
            if (own === "hidden" || own === "collapse") return false;
            let box: Element | null = el;
            while (box && getComputedStyle(box).display === "contents") box = up(box);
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
        const framePlaces = frames.map((f) => ((scope === null || place.has(f)) && onScreen(f) ? (place.get(f) ?? 1e9) : null));
        const unread = { frames: 0, closedHosts: 0, canvases: 0, pseudoText: 0 };
        const all = shadows.length > 0 ? elements : (scope ?? document).querySelectorAll("*");
        for (let i = 0; i < all.length && i < nodeCap; i++) {
          const el = all[i]!;
          const tag = el.tagName;
          if (tag === "IFRAME" || tag === "FRAME") {
            if (!frames.includes(el as HTMLElement) && onScreen(el)) unread.frames++;
          } else if (tag.includes("-") && !el.shadowRoot) {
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
          framePlaces,
          small,
          faint,
          errorPage: new RegExp(errorDocument).test(document.documentURI),
        };
      },
      {
        maxEl: part.maxElements,
        maxText: part.maxText,
        lineMax,
        headingMax: HEADING_MAX,
        headingsMax: HEADINGS_MAX,
        nodeCap: TEXT_NODE_CAP,
        textMax: CONTROL_TEXT_MAX,
        valueMax: CONTROL_VALUE_MAX,
        selectedMax: SELECTED_MAX,
        brokenMax: BROKEN_IMAGES_MAX,
        altMax: ALT_TEXT_MAX,
        fieldTerms: FIELD_TERMS,
        errorDocument: ERROR_DOCUMENT.source,
        minFontPx: MIN_FONT_PX,
        minContrast: MIN_CONTRAST,
        minChromaGap: MIN_CHROMA_GAP,
        painterCap: PAINTER_SCAN_CAP,
        minOpacity: MIN_OPACITY,
        smallPx: SMALL_TEXT_PX,
        faintMax: FAINT_LOOKED_AT,
        scope: part.within,
        frames: part.frames.map((f) => f.element),
      },
    );

  const embedded = await framesIn(page);
  let raw: RawSummary | null;
  let inFramesRead: Awaited<ReturnType<typeof readFrames>>;
  try {
    raw = await read(page, { maxElements, maxText: maxTextLength, within, frames: embedded });
    if (!raw || typeof raw !== "object") throw new Error("the page's content could not be read");
    inFramesRead = await readFrames(embedded, raw, { maxElements, maxText: maxTextLength }, originOf(url), read);
  } finally {
    letGo(embedded);
  }
  const { parts, unread: unreadFrames } = inFramesRead;

  const headings = Array.isArray(raw.headings) ? raw.headings : [];
  const controls = Array.isArray(raw.interactive) ? raw.interactive : [];
  const total = countOf(raw);
  const all = [raw, ...parts.map((p) => p.raw)];
  const left = (what: keyof Unread): number => all.reduce((n, r) => n + (r.unread?.[what] ?? 0), 0);

  const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;
  const [frames, closedHosts, canvases, pseudoText] = [left("frames") + unreadFrames, left("closedHosts"), left("canvases"), left("pseudoText")];
  const unreadParts = [
    frames > 0 ? plural(frames, "frame", "frames") : "",
    closedHosts > 0
      ? plural(closedHosts, "custom element", "custom elements") + " whose content cannot be read (probably a closed shadow root)"
      : "",
  ].filter(Boolean);
  const notReadLines = [
    unreadParts.length ? `The headings, controls and text inside ${unreadParts.join(", ")} are not in this summary.` : "",
    canvases > 0 ? `What is drawn on ${plural(canvases, "canvas", "canvases")} is not in this summary.` : "",
    pseudoText > 0 ? `The ::before/::after text of ${plural(pseudoText, "element", "elements")} is not in this summary.` : "",
  ].filter(Boolean);
  const notRead = notReadLines.length ? `[Not Read]\n${notReadLines.join("\n")}` : "";

  const inFrames = parts.reduce((n, p) => n + countOf(p.raw), 0);
  const countLabel =
    total === 0
      ? unreadParts.length || inFrames > 0
        ? `none outside ${[inFrames > 0 ? "the frames below" : "", unreadParts.length ? "the parts listed under [Not Read]" : ""].filter(Boolean).join(" and ")}`
        : "none"
      : controls.length < total
        ? `showing first ${controls.length} of ${total}`
        : String(total);
  const interactiveSection = [`[Interactive Elements] (${countLabel})`, ...controls.map((c) => formatControl(c, url))].join("\n");

  const frameSections = parts.map(({ name, url: at, raw: r }) => {
    const shown = withoutControls ? [] : r.interactive.map((c) => formatControl(c, at));
    const more = withoutControls ? 0 : countOf(r) - shown.length;
    const lines = [...headingLines(r), ...shown, ...(more > 0 ? [`(+${more} more controls)`] : [])];
    return lines.length > 0 ? [name, ...lines].join("\n") : "";
  });
  const textContent = [
    ...textLinesOf(raw),
    ...parts.flatMap(({ name, raw: r }) => {
      const lines = textLinesOf(r);
      return lines.length > 0 ? [name, ...lines] : [];
    }),
  ].join("\n");

  const outline = [
    headings.length > 0 ? ["[Headings]", ...headingLines(raw)].join("\n") : "",
    withoutControls ? "" : interactiveSection,
    ...frameSections,
    notRead,
  ]
    .filter(Boolean)
    .join("\n\n");
  const elements = [outline, textContent && `[Visible Text]\n${textContent}`].filter(Boolean).join("\n\n");
  const origins = [...new Set(parts.map((p) => p.origin).filter((o) => o !== originOf(url)))];

  return {
    url,
    title: collapse(String(raw.title ?? "")),
    elements,
    outline,
    ...(raw.small || raw.faint ? { legibility: legibilityOf(raw) } : {}),
    headings,
    ...(origins.length > 0 ? { frames: origins } : {}),
    totalInteractive: total + inFrames,
    textContent,
  };
}

/** What of the page is hard to read, with its numbers. A ratio is not rounded up: 4.496 is not the 4.5 that is asked for. */
function legibilityOf({ small, faint }: RawSummary): string {
  const down = (n: number, digits: number): number => Math.floor(n * 10 ** digits + 1e-6) / 10 ** digits;
  return [
    "[Small or Faint Text]",
    ...(small ? [`Smallest: ${down(small.px, 1)} px, ${quote(shownName(small.words))}`] : []),
    ...(faint ? [`Lowest contrast: ${down(faint.contrast, 2)} to 1, ${quote(shownName(faint.words))} (WCAG AA asks for ${faint.needs} at its size)`] : []),
  ].join("\n");
}

const countOf = (raw: RawSummary): number => (Number.isFinite(raw.totalInteractive) ? raw.totalInteractive : (raw.interactive?.length ?? 0));

const headingLines = ({ headings, headingsTotal }: RawSummary): string[] => [
  ...headings,
  ...(headingsTotal > headings.length ? [`(+${headingsTotal - headings.length} more headings)`] : []),
];

function textLinesOf(raw: RawSummary): string[] {
  const lines = Array.isArray(raw.lines) ? [...raw.lines] : [];
  if (raw.brokenImages > BROKEN_IMAGES_MAX) {
    lines.push(`(${raw.brokenImages.toLocaleString("en-US")} images did not load; the first ${BROKEN_IMAGES_MAX} are listed)`);
  }
  if (raw.textCapped || raw.textTotal > raw.textShown) {
    const of = raw.textCapped ? `more than ${raw.textTotal.toLocaleString("en-US")}` : raw.textTotal.toLocaleString("en-US");
    lines.push(`(truncated: showing ${raw.textShown.toLocaleString("en-US")} of ${of} characters)`);
  }
  return lines;
}

// ── frames ──────────────────────────────────────────────────────────

/** What of a document is read. */
interface ReadPart {
  maxElements: number;
  maxText: number;
  within: ElementHandle<Element> | null;
  frames: readonly Embedded[];
}

/** A frame, and the element of the page it is in. */
interface Embedded {
  frame: Frame;
  element: ElementHandle<Element>;
}

interface FramePart {
  /** The first line of its section. */
  name: string;
  origin: string;
  url: string;
  raw: RawSummary;
}

/** The frames directly in a document that can be read. */
async function framesIn(of: Page | Frame): Promise<Embedded[]> {
  const frame = "mainFrame" in of ? of.mainFrame?.() : (of as Partial<Frame>);
  const children = frame?.childFrames?.() ?? [];
  const found = children.slice(0, FRAMES_MAX).map(async (child): Promise<Embedded | null> => {
    const element = await withinReadLimit(child.frameElement(), "looking at a frame", FRAME_LIMIT_MS).catch(() => null);
    return element && { frame: child, element: element as ElementHandle<Element> };
  });
  return (await Promise.all(found)).filter((f): f is Embedded => f !== null);
}

/** The elements are only asked where they are, once: a session's page would keep them. */
function letGo(embedded: readonly Embedded[]): void {
  for (const { element } of embedded) void element.dispose?.().catch(() => undefined);
}

/**
 * Read the frames that are shown, and those in them, in the order of the
 * page. One that does not answer in time is counted as not read: a page is
 * summarized without its frames rather than not at all.
 */
async function readFrames(
  embedded: readonly Embedded[],
  page: RawSummary,
  limits: { maxElements: number; maxText: number },
  origin: string,
  read: (of: Frame, part: ReadPart) => Promise<RawSummary | null>,
): Promise<{ parts: FramePart[]; unread: number }> {
  const parts: FramePart[] = [];
  if (embedded.length === 0) return { parts, unread: 0 };
  let unread = 0;
  let maxElements = Math.max(limits.maxElements - page.interactive.length, Math.min(limits.maxElements, FRAMES_CONTROLS_MIN));
  let maxText = Math.max(limits.maxText - page.textShown, Math.min(limits.maxText, FRAMES_TEXT_MIN));
  const end = Date.now() + FRAMES_LIMIT_MS;
  const shownOf = (found: readonly Embedded[], { framePlaces = [] }: RawSummary, inside: string): Array<{ at: Embedded; inside: string }> =>
    found
      .map((at, i) => ({ at, inside, place: framePlaces[i] ?? null }))
      .filter((f): f is typeof f & { place: number } => f.place !== null)
      .sort((a, b) => a.place - b.place);

  const waiting = shownOf(embedded, page, origin);
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    const { frame } = next.at;
    const url = frame.url();
    // A frame without an address of its own belongs to the page it is in.
    const from = originOf(url) || next.inside;
    const answer = async (): Promise<{ raw: RawSummary | null; found: Embedded[] }> => {
      const found = await framesIn(frame);
      try {
        return { raw: await read(frame, { maxElements, maxText, within: null, frames: found }), found };
      } finally {
        letGo(found);
      }
    };
    const left = Math.min(FRAME_LIMIT_MS, end - Date.now());
    const got = left > 0 && parts.length < FRAMES_MAX ? await withinReadLimit(answer(), "reading a frame", left).catch(() => null) : null;
    // What a frame shows that could not load its page is the browser's own words.
    if (!got?.raw || got.raw.errorPage) {
      unread++;
      continue;
    }
    const { raw, found } = got;
    maxElements = Math.max(0, maxElements - raw.interactive.length);
    maxText = Math.max(0, maxText - raw.textShown);
    parts.push({ name: from === origin ? "[Frame]" : `[Frame ${new URL(from).host}]`, origin: from, url, raw });
    waiting.unshift(...shownOf(found, raw, from));
  }
  return { parts, unread };
}

/** "" for an address that has none, such as `about:blank`. */
function originOf(url: string): string {
  return /^https?:/.test(url) && URL.canParse(url) ? new URL(url).origin : "";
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
  // As a browser reads `role`: the first word of it that it knows, or else
  // what the element is without one.
  const role = c.role.toLowerCase().split(/\s+/).find((word) => CONTROL_ROLES.has(word)) ?? c.type;
  const named = shownName(c.label && c.labelCut ? `${c.label.trimEnd()}…` : (c.label ?? ""), [], role);
  const label = [c.text, c.ariaLabel, c.placeholder].some((said) => shownName(said, [], role) === named) ? "" : named;
  const id = c.id ? (/^[A-Za-z][\w-]*$/.test(c.id) ? `#${c.id}` : `#${quote(c.id)}`) : "";
  const href = c.href ? displayHref(c.href, c.absHref, pageUrl) : "";
  return [
    `<${c.tag}${id}`,
    c.type && c.type !== "submit" ? ` type=${quote(c.type)}` : "",
    c.role ? ` role=${quote(c.role)}` : "",
    label ? ` label=${quote(label)}` : "",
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
