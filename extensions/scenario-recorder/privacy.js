// What the recorder leaves out: the values typed into a page, the tokens in
// its address, and more of its text than a step needs. Loaded before
// content.js, popup.js and background.js, and by src/recorder-core.ts, so
// that all of them leave out the same.

(() => {
  /** The most of a page's text that stands in a step. */
  const TEXT_MAX = 60;

  /** Parameter names that hold a credential wherever these stand in them. */
  const SENSITIVE_PART = /token|secret|passw|passcode|session|signature|credential|api[-_.]?key|access[-_.]?key|private[-_.]?key|(?:auth|verification|login|reset|invite)[-_.]?code|jwt|csrf|xsrf|saml/i;
  /** Parameter names that hold one when they are the whole name or a word of it. */
  const SENSITIVE_WORDS = new Set(["auth", "authorization", "code", "key", "nonce", "otp", "pass", "pin", "pwd", "sid", "sig", "state", "ticket", "totp"]);
  /** Words that make `code` and `key` ordinary again: `zip_code`, `sort_key`. */
  const ORDINARY_BEFORE = /(?:^|[^a-z])(?:zip|post|postal|country|area|language|lang|currency|product|sort|category)[-_.]?(?:code|key)$/i;

  function isSensitiveName(name) {
    if (SENSITIVE_PART.test(name)) return true;
    if (ORDINARY_BEFORE.test(name)) return false;
    const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/);
    return words.some((word) => SENSITIVE_WORDS.has(word));
  }

  /** The parts of an ordinary name in an address: `summer`, `2026`, `iphone15`, `256gb`. */
  const PLAIN_PART = /^(?:[a-z]{1,24}|\d{1,8}|[a-z]{1,15}\d{1,4}|\d{1,4}[a-z]{1,4})$/i;

  /** Long, with letters and digits that make no words: a token, whatever it is called. The usual form of an id is not one. */
  function looksLikeToken(value) {
    if (/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) return false;
    return /^[\w.~+/=-]{20,}$/.test(value) && /\d/.test(value) && /[a-z]/i.test(value) && !value.split(/[-_.~+/=]/).every((part) => part === "" || PLAIN_PART.test(part));
  }

  function decoded(text) {
    try {
      return decodeURIComponent(text.replace(/\+/g, " "));
    } catch {
      return text;
    }
  }

  /** `a=1&token=x` without the parameters that hold a credential. An address inside a parameter counts with it. */
  function cleanParams(params) {
    return params
      .split("&")
      .filter((param) => {
        const at = param.indexOf("=");
        if (at < 0) return !looksLikeToken(decoded(param));
        const value = decoded(param.slice(at + 1));
        const inside = [...value.matchAll(/[?&#;]([^=&?#;]+)=[^&]/g)].some((m) => isSensitiveName(m[1]));
        return !isSensitiveName(decoded(param.slice(0, at))) && !looksLikeToken(value) && !inside;
      })
      .join("&");
  }

  /** An address without a sign-in, credentials in its parameters, or tokens in its path. */
  function cleanUrl(address) {
    let url;
    try {
      url = new URL(address);
    } catch {
      return "about:blank";
    }
    url.username = "";
    url.password = "";
    url.search = cleanParams(url.search.slice(1));
    const hash = url.hash.slice(1);
    const at = hash.indexOf("?");
    if (at >= 0) {
      const kept = cleanParams(hash.slice(at + 1));
      url.hash = hash.slice(0, at) + (kept && "?" + kept);
    } else if (hash.includes("=") || looksLikeToken(decoded(hash))) url.hash = cleanParams(hash);
    if (/^https?:$/.test(url.protocol)) {
      url.pathname = url.pathname.split("/").map((part) => (looksLikeToken(decoded(part)) ? "REMOVED" : part)).join("/");
    }
    return withoutPlaceholders(url.href, "$%7B");
  }

  /** A page must not write `${env.X}` itself: a scenario reads that variable when it runs. */
  function withoutPlaceholders(text, instead) {
    return text.split("${").join(instead);
  }

  /** A page's text for a step: on one line, and at most TEXT_MAX characters long. */
  function shortText(text) {
    const line = withoutPlaceholders(String(text).replace(/\s+/g, " ").trim(), "$ {");
    return line.length > TEXT_MAX ? line.slice(0, TEXT_MAX - 1) + "…" : line;
  }

  /** The beginning of a page's text for a selector. Empty when nothing of it can be used. */
  function selectorText(text, max = TEXT_MAX) {
    return text.slice(0, max).split("${")[0];
  }

  /** Names the variable each field's value is read from: a function of the field's label and selector. */
  function fieldVariables() {
    const fields = new Map();
    return (label, selector) => {
      const words = label.toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 40).replace(/^_+|_+$/g, "");
      const base = "TEST_" + (words || "VALUE");
      let name = base;
      for (let n = 2; fields.has(name) && fields.get(name) !== selector; n++) name = base + "_" + n;
      fields.set(name, selector);
      return "${env." + name + "}";
    };
  }

  globalThis.recorderPrivacy = { cleanUrl, shortText, selectorText, fieldVariables };
})();
