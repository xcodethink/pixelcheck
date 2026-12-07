/**
 * DOM Summary Extractor — Compact page representation for LLM context.
 *
 * Extracts interactive elements, headings, landmarks, and visible text
 * into a compact string suitable for planner/navigator LLM calls.
 * Designed to stay within ~2K tokens while preserving navigational value.
 */

import type { Page } from "playwright";

export interface DomSummary {
  /** Current page URL */
  url: string;
  /** Page title */
  title: string;
  /** Compact DOM representation */
  elements: string;
  /** Total interactive element count (before truncation) */
  totalInteractive: number;
  /** Visible text snippets (headings, paragraphs) */
  textContent: string;
}

/**
 * Extract a compact DOM summary optimized for LLM context windows.
 * Includes interactive elements, headings, and key visible text.
 *
 * @param maxElements Maximum interactive elements to include (default 50)
 * @param maxTextLength Maximum characters for text content (default 500)
 */
export async function extractDomSummary(
  page: Page,
  maxElements = 50,
  maxTextLength = 500,
): Promise<DomSummary> {
  const url = page.url();

  const result = await page.evaluate(
    ({ maxEl, maxText }) => {
      const interactives = document.querySelectorAll(
        'a, button, input, select, textarea, [role="button"], [role="link"], ' +
          '[role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], ' +
          '[role="switch"], [role="combobox"], [tabindex]:not([tabindex="-1"])',
      );
      const headingEls = document.querySelectorAll("h1, h2, h3");
      const textElements = document.querySelectorAll("p, li, td, span, label, [role='alert']");

      const items: string[] = [];
      let total = 0;
      const headings: string[] = [];
      const textParts: string[] = [];
      let textLen = 0;

      // One pass over the three groups so the visibility check below is
      // written once. It is inline rather than a helper function: esbuild
      // wraps named functions in `__name(...)`, which does not exist inside
      // the page, and the whole evaluate would throw.
      const groups: Array<[kind: "interactive" | "heading" | "text", els: Element[]]> = [
        ["interactive", Array.from(interactives)],
        ["heading", Array.from(headingEls)],
        ["text", Array.from(textElements)],
      ];
      for (const [kind, els] of groups) {
        for (const el of els) {
          let rawLength = 0;
          if (kind === "interactive") {
            total++;
            if (items.length >= maxEl) continue;
          } else if (kind === "heading") {
            if (headings.length >= 10) break;
          } else {
            if (textLen >= maxText) break;
            // Cheap filter before the visibility work: taking hidden parts
            // out only shortens the text, so this stays too short.
            rawLength = (el.textContent ?? "").trim().replace(/\s+/g, " ").length;
            if (rawLength < 5) continue;
          }

          // ── Is it visible? ─────────────────────────────────────
          // Text has to be seen to count: a pre-rendered "Payment
          // successful" banner at opacity 0 must not read as success.
          // Controls only drop out when they cannot be used either: a
          // transparent file input or checkbox still works, so opacity and
          // clipping are not checked for them.
          const strict = kind !== "interactive";

          // Headings and text are read from the text a person can see, not
          // from textContent: a visible paragraph can hold a hidden "Payment
          // successful" span. So each element that directly holds text inside
          // this one is judged as well, by the same rules. Controls keep their
          // full text: an icon button's screen-reader-only label is its name.
          const targets: Element[] = [el];
          if (strict) {
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
              const owner = n.parentElement;
              if (owner && owner !== el && (n.nodeValue ?? "").trim() && !targets.includes(owner)) {
                targets.push(owner);
              }
            }
          }
          // The length limit applies to the visible text. When the element
          // holds all of its text itself, that is its whole text if it is
          // visible at all, so a long one is skipped without the checks.
          if (kind === "text" && targets.length === 1 && rawLength > 200) continue;

          // What is judged, per element that holds text: display:none and
          // content-visibility (checkVisibility), visibility on the element
          // itself (inherited, so it also covers a display:contents holder
          // whose box belongs to an ancestor), opacity on it or an ancestor,
          // an empty or 1px box, clipping by clip, clip-path or overflow,
          // and a position past the page's top or left edge. Not judged:
          // transparent text colour (gradient text uses it and is visible),
          // font-size 0 or text-indent inside a box that is itself shown, and
          // text covered by another element.

          // A target stays in `hidden` unless it passes every check.
          const hidden = new Set<Element>();
          for (const target of targets) {
            hidden.add(target);
            const ownVisibility = getComputedStyle(target).visibility;
            if (ownVisibility === "hidden" || ownVisibility === "collapse") continue;
            // display:contents has no box of its own: judge it by the nearest
            // ancestor that has one, and measure its contents.
            let box: Element | null = target;
            while (box && getComputedStyle(box).display === "contents") box = box.parentElement;
            if (!box) continue;
            const check = (box as Element & { checkVisibility?: (o: object) => boolean })
              .checkVisibility;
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
              // an absolutely positioned or fixed box is passed, outer
              // overflow may not apply, so it is no longer checked: this
              // errs towards keeping text. <body> and <html> are left out;
              // their overflow governs the window's scrolling.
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
                  /^rect\(\s*(-?[\d.]+)px,?\s*(-?[\d.]+)px,?\s*(-?[\d.]+)px,?\s*(-?[\d.]+)px\s*\)$/.exec(
                    s.clip,
                  );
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
            }
            hidden.delete(target);
          }
          if (hidden.has(el)) continue;

          let shownText = "";
          if (strict) {
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let n = walker.nextNode(); n; n = walker.nextNode()) {
              const owner = n.parentElement;
              if (owner && owner !== el && hidden.has(owner)) continue;
              shownText += n.nodeValue ?? "";
            }
            shownText = shownText.trim().replace(/\s+/g, " ");
          }

          if (kind === "heading") {
            const level = el.tagName.toLowerCase();
            headings.push(`${level}: ${shownText.slice(0, 80)}`);
            continue;
          }
          if (kind === "text") {
            if (shownText.length < 5 || shownText.length > 200) continue;
            textParts.push(shownText);
            textLen += shownText.length;
            continue;
          }

          const tag = el.tagName.toLowerCase();
          const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60);
          const role = el.getAttribute("role") ?? "";
          const type = (el as HTMLInputElement).type ?? "";
          const placeholder = el.getAttribute("placeholder") ?? "";
          const ariaLabel = el.getAttribute("aria-label") ?? "";
          const href = tag === "a" ? (el as HTMLAnchorElement).pathname : "";
          const id = el.id ? `#${el.id}` : "";
          const disabled = (el as HTMLButtonElement).disabled ? " [disabled]" : "";
          // Redact sensitive field values before they leave the machine for the
          // LLM. The screenshot path masks password/secret/card inputs; this text
          // path must too, or a typed password/OTP/token/server-reflected secret
          // leaks even with --redact-inputs on.
          const SENSITIVE_HINT =
            /pass|pwd|otp|2fa|mfa|cvc|cvv|card|ssn|secret|token|auth|session|\bpin\b|bearer|csrf|xsrf|credential|security[-_]?code|account[-_]?number/i;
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
          const value = !rawValue
            ? ""
            : isSensitiveField
              ? "[redacted]"
              : rawValue.slice(0, 30);

          const parts = [
            `<${tag}${id}`,
            type && type !== "submit" ? ` type="${type}"` : "",
            role ? ` role="${role}"` : "",
            ariaLabel ? ` aria-label="${ariaLabel}"` : "",
            placeholder ? ` placeholder="${placeholder}"` : "",
            href ? ` href="${href}"` : "",
            disabled,
            ">",
            text ? ` "${text}"` : "",
            value ? ` value="${value}"` : "",
          ];
          items.push(parts.filter(Boolean).join(""));
        }
      }

      return {
        title: document.title,
        elements: items.join("\n"),
        totalInteractive: total,
        headings: headings.join("\n"),
        textContent: textParts.join("\n").slice(0, maxText),
      };
    },
    { maxEl: maxElements, maxText: maxTextLength },
  ).catch(() => ({
    title: "(unable to read page)",
    elements: "(unable to read DOM)",
    totalInteractive: 0,
    headings: "",
    textContent: "",
  }));

  // Compose final summary
  const sections = [
    result.headings && `[Headings]\n${result.headings}`,
    `[Interactive Elements] (${result.totalInteractive} total, showing first ${maxElements})\n${result.elements}`,
    result.textContent && `[Visible Text]\n${result.textContent}`,
  ].filter(Boolean);

  return {
    url,
    title: result.title,
    elements: sections.join("\n\n"),
    totalInteractive: result.totalInteractive,
    textContent: result.textContent,
  };
}

/**
 * Format a DomSummary as a compact string for LLM prompts.
 */
export function formatDomSummary(summary: DomSummary): string {
  return [
    `URL: ${summary.url}`,
    `Title: ${summary.title}`,
    "",
    summary.elements,
  ].join("\n");
}
