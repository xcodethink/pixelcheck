// Content script — captures user interactions on the active page.
// Compiled-free (ES5/6 no imports); talks to background.js via chrome.runtime messages.
//
// Responsibilities:
//   - When recording is enabled, attach click / change / submit / keydown listeners
//   - For each event, derive a canonical selector + label and forward an action,
//     without what was typed, with a cleaned address and little of the page's text
//     (see privacy.js)
//   - When recording is disabled, detach cleanly so the page feels normal

(() => {
  const RECORDING_KEY = "__AV_RECORDING__";
  const { cleanUrl, shortText, selectorText } = globalThis.recorderPrivacy;
  let listeners = [];

  function log(action) {
    chrome.runtime.sendMessage({ type: "action", action }).catch(() => {});
  }

  function deriveSelector(el) {
    if (!el) return "";
    if (el.getAttribute) {
      const testId = el.getAttribute("data-testid") || el.getAttribute("data-test-id");
      if (testId && selectorText(testId, testId.length) === testId) return '[data-testid="' + testId + '"]';
    }
    if (el.id && /^[a-z][a-z0-9_-]{1,30}$/i.test(el.id) && !/\d{3,}/.test(el.id)) {
      return "#" + el.id;
    }
    const aria = (el.getAttribute && el.getAttribute("aria-label")) || "";
    const start = selectorText(aria);
    if (start) return el.tagName.toLowerCase() + "[aria-label" + (start === aria ? "" : "^") + '="' + escapeAttr(start) + '"]';
    const text = selectorText(textOf(el), 40);
    if (text) return el.tagName.toLowerCase() + ':has-text("' + escapeAttr(text) + '")';
    return el.tagName ? el.tagName.toLowerCase() : "element";
  }
  function escapeAttr(s) { return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"'); }
  /** The page's own text. What an editor holds was typed. */
  function textOf(el) { return el.isContentEditable ? "" : (el.textContent || "").trim(); }

  function labelOf(el) {
    if (!el) return "";
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria) return shortText(aria);
    const placeholder = el.getAttribute && el.getAttribute("placeholder");
    if (placeholder) return shortText(placeholder);
    return shortText(textOf(el));
  }
  function roleOf(el) {
    if (!el) return "";
    const explicit = el.getAttribute && el.getAttribute("role");
    if (explicit) return explicit;
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button") return "button";
    if (tag === "input") return el.type === "submit" ? "button" : "input";
    if (tag === "textarea") return "input";
    if (tag === "select") return "select";
    return tag;
  }

  function onClick(e) {
    const el = e.target;
    log({
      kind: "click",
      timestamp: Date.now(),
      url: cleanUrl(location.href),
      selector: deriveSelector(el),
      label: labelOf(el),
      role: roleOf(el),
    });
  }
  function onChange(e) {
    const el = e.target;
    if (el.type === "password") return; // never record passwords
    if (el.type === "checkbox" || el.type === "radio") return; // the click says it
    log({
      kind: "change",
      timestamp: Date.now(),
      url: cleanUrl(location.href),
      selector: deriveSelector(el),
      label: labelOf(el),
      role: roleOf(el),
    });
  }
  function onSubmit(e) {
    const el = e.target;
    log({
      kind: "submit",
      timestamp: Date.now(),
      url: cleanUrl(location.href),
      selector: deriveSelector(el),
      label: labelOf(el),
      role: "form",
    });
  }
  function onKeyDown(e) {
    if (e.key === "Enter" || e.key === "Escape") {
      log({ kind: "key", timestamp: Date.now(), url: cleanUrl(location.href), key: e.key });
    }
  }

  function attach() {
    if (listeners.length > 0) return;
    const pairs = [
      ["click", onClick, true],
      ["change", onChange, true],
      ["submit", onSubmit, true],
      ["keydown", onKeyDown, true],
    ];
    for (const [name, fn, capture] of pairs) {
      document.addEventListener(name, fn, capture);
      listeners.push([name, fn, capture]);
    }
    // Record the initial visit
    log({ kind: "visit", timestamp: Date.now(), url: cleanUrl(location.href) });
  }
  function detach() {
    for (const [name, fn, capture] of listeners) {
      document.removeEventListener(name, fn, capture);
    }
    listeners = [];
  }

  // Sync state from storage + listen for toggles from the popup
  chrome.storage.local.get([RECORDING_KEY]).then((v) => {
    if (v[RECORDING_KEY]) attach();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !(RECORDING_KEY in changes)) return;
    if (changes[RECORDING_KEY].newValue) attach();
    else detach();
  });
})();
