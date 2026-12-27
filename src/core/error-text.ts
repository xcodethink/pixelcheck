/**
 * Turn a failure into text a model can act on.
 *
 * Browser errors arrive as Playwright wrote them for a person at a
 * terminal: a short first line, then a "Call log:" of every retry, dimmed
 * with terminal colour codes. An overlay that blocks a click produced a
 * reply of several thousand characters that repeated the same lines and
 * never said what to do. A model reads the first line, so the first line
 * says what happened, whether retrying can help, and what to do next.
 *
 * `describeError` returns:
 *   - line 1: that summary, at most {@link ERROR_LINE_MAX} characters;
 *   - line 2, when the error was recognised: `Detail:` and Playwright's own
 *     first line, so nothing it said is lost, and what a browser that did not
 *     start wrote itself;
 *   - for an unrecognised error: its own lines, with the call log, the
 *     install banner and the colour codes removed.
 */

import { sentBeforeTimeout, UnconfirmedKeyError } from "./action-timeout.js";
import { MISSING_API_KEY_MESSAGE } from "./llm.js";

export const ERROR_LINE_MAX = 200;

/** What the failing call was doing, when the caller knows. */
export interface ErrorContext {
  /** The address being opened. */
  url?: string;
  /** The action that failed, such as "click" or "fill". */
  action?: string;
  /** The selector the action targeted. */
  selector?: string;
}

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;]*[A-Za-z]/g;

/** Cut `text` to `max` characters, marking the cut. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Cut only the first line of `text` to `max` characters; later lines stay. */
export function clipFirstLine(text: string, max: number = ERROR_LINE_MAX): string {
  const nl = text.indexOf("\n");
  if (nl === -1) return clipText(text, max);
  return clipText(text.slice(0, nl), max) + text.slice(nl);
}

/**
 * The message without colour codes, Playwright's call log, or the boxed
 * "Looks like Playwright was just installed" banner (whose advice,
 * `npx playwright install`, can fetch a browser build that does not match
 * the one PixelCheck launches).
 */
function cleanMessage(message: string): string {
  const lines = message.replace(ANSI_PATTERN, "").split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^\s*Call log:\s*$/.test(line)) break;
    if (/^\s*[╔║╚]/.test(line)) continue;
    kept.push(line.trimEnd());
  }
  return kept.join("\n").trim();
}

/** The call log lines, without colour codes, for facts the first line lacks. */
function callLog(message: string): string {
  const plain = message.replace(ANSI_PATTERN, "");
  const at = plain.search(/^\s*Call log:\s*$/m);
  return at === -1 ? "" : plain.slice(at);
}

/** What a browser that did not start wrote before it ended, such as a library it lacks. */
function browserWords(message: string): string {
  if (!/^browserType\.launch/.test(message)) return "";
  const said = [...message.matchAll(/^\[pid=\d+\]\[err\] (.*\S)/gm)].map((m) => m[1]!);
  return [...new Set(said)].slice(0, 2).join(" ");
}

/** The `error_code` of a step that did not happen because something lies over its element. */
export const COVERED = "covered";

const blockerIn = (log: string): string | undefined => /- (<.+?>) intercepts pointer events/.exec(log)?.[1];

/** The element that lay over the one an action was for until its time ran out; undefined for any other failure. */
export function coveredBy(err: unknown): string | undefined {
  if (!(err instanceof Error) || sentBeforeTimeout(err)) return undefined;
  return /^\w+\.\w+: Timeout \d+ms exceeded/.test(firstLine(cleanMessage(err.message))) ? blockerIn(callLog(err.message)) : undefined;
}

/** Whether time ran out before any element matched: the page has none, or it did not answer. */
export function foundNothing(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /^\w+\.\w+: Timeout \d+ms exceeded/.test(firstLine(cleanMessage(err.message))) && matchedNothing(callLog(err.message));
}

function matchedNothing(log: string): boolean {
  return !/locator resolved to/.test(log) && /waiting for/.test(log);
}

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ""
  );
}

const NET_REASONS: Array<[RegExp, string]> = [
  [/^NAME_NOT_RESOLVED$|^NAME_RESOLUTION_FAILED$/, "the host name does not resolve. Retrying will not help; check the address for a typo."],
  [/^CONNECTION_REFUSED$/, "nothing accepted the connection. Start the server or check the port, then retry."],
  [/^UNSAFE_PORT$/, "the browser refuses to open that port. Serve the page on another port, such as 8000 or 8080."],
  [/^(CONNECTION_)?TIMED_OUT$/, "the connection timed out. Retry once; if it fails again, check the address and the network."],
  [/^(CERT_|SSL_)/, "the site's certificate is not trusted. Retrying will not help; use a valid certificate, or http for a local server."],
  [/^(INTERNET_DISCONNECTED|NETWORK_CHANGED|ADDRESS_UNREACHABLE|NETWORK_ACCESS_DENIED)$/, "the network is not reachable. Retry when the machine is online."],
  [/^TOO_MANY_REDIRECTS$/, "the page redirects in a loop. Retrying will not help; check the address."],
  [/^ABORTED$/, "the page started another navigation or a download. Retry once."],
  [
    /^(CONTENT_LENGTH_MISMATCH|INCOMPLETE_CHUNKED_ENCODING)$/,
    "the server closed the connection in the middle of the page. Retry once; if it fails again, check the server.",
  ],
  [/^(EMPTY_RESPONSE|CONNECTION_RESET|CONNECTION_CLOSED)$/, "the server closed the connection without a page. Retry once; if it fails again, check the server."],
];

/** Firefox's names for failures Chromium names in {@link NET_REASONS}. */
const FIREFOX_CODES: Array<[RegExp, string]> = [
  [/^NS_ERROR_UNKNOWN_HOST$/, "NAME_NOT_RESOLVED"],
  [/^NS_ERROR_CONNECTION_REFUSED$/, "CONNECTION_REFUSED"],
  [/^NS_ERROR_PORT_ACCESS_NOT_ALLOWED$/, "UNSAFE_PORT"],
  [/^NS_ERROR_NET_TIMEOUT$/, "TIMED_OUT"],
  [/^(SSL|SEC|MOZILLA_PKIX)_ERROR_/, "CERT_INVALID"],
  [/^NS_ERROR_OFFLINE$/, "INTERNET_DISCONNECTED"],
  [/^NS_ERROR_REDIRECT_LOOP$/, "TOO_MANY_REDIRECTS"],
  [/^NS_BINDING_ABORTED$/, "ABORTED"],
  [/^NS_ERROR_NET_PARTIAL_TRANSFER$/, "INCOMPLETE_CHUNKED_ENCODING"],
  [/^NS_ERROR_NET_(RESET|INTERRUPT|EMPTY_RESPONSE)$/, "EMPTY_RESPONSE"],
];

/**
 * WebKit's words for the same: its own, and those of the network library it
 * has on macOS, Linux (GLib and libsoup) and Windows (libcurl). The first
 * that fits counts: on Linux "Could not connect to <host>: " comes before
 * the reason.
 */
const WEBKIT_REASONS: Array<[RegExp, string]> = [
  [/ in the middle of the page$|^Transferred a partial file/, "INCOMPLETE_CHUNKED_ENCODING"],
  [/hostname could not be found|\bError resolving |could(n't| not) resolve/i, "NAME_NOT_RESOLVED"],
  [/\b(certificate|TLS|SSL)\b/, "CERT_INVALID"],
  [/\btimed out\b|^Timeout was reached/i, "TIMED_OUT"],
  [/appears to be offline|network is unreachable|no route to host/i, "INTERNET_DISCONNECTED"],
  [/connection was lost|terminated unexpectedly|reset by peer|broken pipe|returned nothing|\bdata (from|to) the peer/i, "EMPTY_RESPONSE"],
  [/^Could(n't| not) connect/i, "CONNECTION_REFUSED"],
  [/^Not allowed to use restricted network port\b/, "UNSAFE_PORT"],
  [/\bredirects\b/i, "TOO_MANY_REDIRECTS"],
  [/^Aborted: |cancelled(; maybe frame was detached\?)?$|^Frame load interrupted/i, "ABORTED"],
];
/** What is wrong with a proxy is said in the same words, and not the site's fault. */
const WEBKIT_PROXY = /\bproxy (server|name)\b/i;
/** Where they stand when a page did not open. */
const WEBKIT_LOAD_ERROR = /^page\.(?:goto|reload|goBack|goForward): (.+?)(?: at \S+)?$/;

/** Why a page did not open in WebKit; undefined for a message that is not its own. */
function webkitReason(line: string): string | undefined {
  const words = WEBKIT_LOAD_ERROR.exec(line)?.[1];
  if (words === undefined || WEBKIT_PROXY.test(words)) return undefined;
  const code = WEBKIT_REASONS.find(([pattern]) => pattern.test(words))?.[1];
  return code && NET_REASONS.find(([pattern]) => pattern.test(code))?.[1];
}

/** What was simulated when a page did not open, or not in time, as a sentence. */
const simulated = new WeakMap<Error, { why: string; url?: string }>();

/** Say that `why`, which the caller asked for, is the reason for `err`, and not the site. */
export function blame(err: Error, why: string | undefined, url?: string): void {
  if (why !== undefined) simulated.set(err, { why, url });
}

/** How a page that did not open is named: by Chromium anywhere in the message, by Firefox right after the action. */
const LOAD_ERROR = /(net::ERR_[A-Z0-9_]+)(?: at (\S+))?|^\S+: ((?:NS|SSL|SEC|MOZILLA_PKIX)_[A-Z0-9_]+)(?: at (\S+))?/;

/** `name` is what the browser calls the failure, such as net::ERR_ABORTED or NS_BINDING_ABORTED. */
export function netReason(name: string): string {
  const code = name.startsWith("net::ERR_") ? name.slice("net::ERR_".length) : FIREFOX_CODES.find(([pattern]) => pattern.test(name))?.[1];
  for (const [pattern, reason] of NET_REASONS) if (code !== undefined && pattern.test(code)) return reason;
  return `the browser could not load it (${name}). Retry once; if it fails again, check the address.`;
}

/** What to do about each error type the Anthropic API returns. */
const API_ERROR_SUMMARIES: Record<string, string> = {
  authentication_error:
    "The Anthropic API rejected ANTHROPIC_API_KEY: the key is wrong, revoked or expired. Set a valid key and restart PixelCheck; retrying unchanged fails the same way.",
  permission_error:
    "The Anthropic API refused the request: ANTHROPIC_API_KEY may not use this model or feature. Check the key's access; retrying unchanged fails the same way.",
  not_found_error:
    "The Anthropic API does not know the requested model. Check the model name in the configuration; retrying unchanged fails the same way.",
  rate_limit_error: "The Anthropic API rate limit was reached. Wait a minute, then retry.",
  overloaded_error: "The Anthropic API is overloaded. Retry in a minute.",
  api_error: "The Anthropic API had an internal error. Retry once; if it fails again, try later.",
};

const NO_CREDIT =
  "The Anthropic account behind ANTHROPIC_API_KEY has no credit left. Add credit or use another key; retrying unchanged fails the same way.";

const NO_KEY =
  "ANTHROPIC_API_KEY is not set, so no model can be called. Set it where PixelCheck runs (for MCP, the server's env in the client config), then retry.";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** The `error` member of an Anthropic API error body, `{"type":"error","error":{...}}`. */
function apiErrorOf(body: unknown): { type: string; message: string } | null {
  if (!isRecord(body) || body.type !== "error" || !isRecord(body.error)) return null;
  const { type, message } = body.error;
  return typeof type === "string" ? { type, message: typeof message === "string" ? message : "" } : null;
}

/**
 * The Anthropic API's error, when `err` is a failed API call. It is read from
 * the SDK's error object (an HTTP status and the parsed body), or, when only
 * text is left, from a message that is exactly the SDK's
 * `<status> <body as JSON>`. Text found anywhere else does not count: a
 * page under test can show the same words, and Playwright quotes the page in
 * its call log. A status number alone does not count either: a page that
 * answers 401 is not a key problem.
 */
function anthropicApiError(err: unknown, raw: string): { type: string; message: string } | null {
  if (isRecord(err) && typeof err.status === "number") {
    const fromBody = apiErrorOf(err.error);
    if (fromBody) return fromBody;
  }
  const sdkText = /^\d{3} (\{.*\})$/.exec(raw.trim());
  if (!sdkText) return null;
  try {
    return apiErrorOf(JSON.parse(sdkText[1]!));
  } catch {
    return null;
  }
}

/** What to do about a failed or impossible model call, or null when it is something else. */
function modelErrorSummary(err: unknown, raw: string): string | null {
  if (raw.trim() === MISSING_API_KEY_MESSAGE) return NO_KEY;
  const apiError = anthropicApiError(err, raw);
  if (!apiError) return null;
  // A credit problem comes back as an invalid_request_error, a type that
  // otherwise says nothing actionable, so it is told apart by its message.
  if (apiError.type === "invalid_request_error" && /credit balance is too low/i.test(apiError.message)) {
    return NO_CREDIT;
  }
  return API_ERROR_SUMMARIES[apiError.type] ?? null;
}

/** "click" → "Click", for the start of a sentence. */
function capitalized(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** What to do after an action that may have taken effect although its time ran out: not the same again. */
const MAY_HAVE_TAKEN_EFFECT =
  "and it may have taken effect. Look at the page before you repeat it: a second try could do it twice.";

function summarize(message: string, log: string, ctx: ErrorContext, sent: boolean, asked?: { why: string; url?: string }): string | null {
  const url = ctx.url ?? asked?.url ? clipText((ctx.url ?? asked?.url)!, 80) : undefined;

  if (asked) {
    const late = /: Timeout (\d+)ms exceeded/.exec(firstLine(message));
    return late ? `Opening ${url} timed out after ${late[1]} ms. ${asked.why}` : `Could not open ${url}: ${asked.why}`;
  }

  const missing = /Executable doesn't exist at ([^\n]+)/.exec(message);
  if (missing) {
    const headless = /headless[_-]shell/i.test(missing[1]!);
    return headless
      ? "The browser is not installed. Call the doctor tool with fix: true (or run `pixelcheck install` in a terminal), then retry."
      : "The visible browser (full Chromium) is not installed. Ask the user to run `pixelcheck install --headed` in a terminal, or retry with headless: true.";
  }

  // Only as Node says it, at the start: a page can show the same words.
  if (/^(ENOSPC|EDQUOT): /.test(message)) {
    return "The disk is full, so PixelCheck could not save its files. Free some space, then retry; retrying without that fails the same way.";
  }

  if (/Host system is missing dependencies to run browsers/.test(message)) {
    return "The browser cannot start: this system lacks libraries it needs. Ask the user to run `npx playwright install-deps` in a terminal, then retry.";
  }

  // The browser itself did not start (it crashed, hung, or could not be
  // run): no page was opened, so nothing about the page or a selector applies.
  const launch = /^browserType\.launch\w*:(?: Timeout (\d+)ms exceeded)?/.exec(firstLine(message));
  if (launch) {
    return launch[1]
      ? `The browser did not start within ${launch[1]} ms. Call the doctor tool to find out why, then retry.`
      : "The browser could not start. Call the doctor tool to find out why, then retry.";
  }

  if (/^\S+: Download is starting/.test(firstLine(message))) {
    return `${url ?? "The address"} is a file to download, not a page, and PixelCheck saves no files. Open the page that links to it instead.`;
  }

  const net = LOAD_ERROR.exec(message);
  if (net) {
    const at = net[2] ?? net[4];
    const where = url ?? (at ? clipText(at, 80) : "the page");
    return `Could not open ${where}: ${netReason((net[1] ?? net[3])!)}`;
  }

  const inWebKit = webkitReason(firstLine(message));
  if (inWebKit) return `Could not open ${url ?? "the page"}: ${inWebKit}`;

  if (/Cannot take screenshot larger than/.test(firstLine(message))) {
    return "The page is too long for one screenshot in Firefox (over 32767 px). Pass full_page: false, or zoom on a part of it, or leave out `browser`.";
  }
  if (/Screenshot clip dimensions are too large/.test(firstLine(message))) {
    return "The page is too long for one screenshot. Pass full_page: false, or zoom on a part of it.";
  }

  if (/Emulation\.setDeviceMetricsOverride|width and height values must be positive/i.test(message)) {
    return "The viewport is invalid: width and height must be positive whole numbers. Fix the arguments; sending them again unchanged fails the same way.";
  }

  if (/Target (page, context or browser )?(has been )?closed|Browser has been closed|browser has disconnected/i.test(message)) {
    return "The browser closed during the call. Retry once; if it happens again, call the doctor tool.";
  }

  const strict = /strict mode violation: (\S.*?) resolved to (\d+) elements/.exec(message);
  if (strict) {
    const sel = clipText(ctx.selector ?? strict[1]!, 50);
    return `${sel} matches ${strict[2]} elements, so the action is ambiguous. Make the selector match one element (an id, its text, or :nth-match), then retry.`;
  }

  const timeout = /^(\w+)\.(\w+): Timeout (\d+)ms exceeded/.exec(firstLine(message));
  if (timeout) {
    const [, owner, method, ms] = timeout as unknown as [string, string, string, string];
    // A screenshot of the whole page waits on no element: it times out
    // when the page does not answer, or its web fonts do not load.
    if (owner === "page" && method === "screenshot") {
      return `Taking the screenshot timed out after ${ms} ms: the page is busy running a script, still navigating, or still loading a web font. Retry once the page has finished loading.`;
    }
    if (method === "goto" || /navigating to/.test(log)) {
      const where = url ?? clipText(/navigating to "([^"]+)"/.exec(log)?.[1] ?? "the page", 80);
      return `Opening ${where} timed out after ${ms} ms. Retry with a larger timeout_ms; if the page keeps loading in the background, set wait_for to "domcontentloaded".`;
    }
    const action = ctx.action ?? method;
    const sel = clipText(ctx.selector ?? /waiting for (locator\(.*?\)|getBy\w+\(.*?\))/.exec(log)?.[1] ?? "the target", 50);
    if (sent) return `${capitalized(action)} on ${sel} did not finish within ${ms} ms, ${MAY_HAVE_TAKEN_EFFECT}`;
    const blocker = blockerIn(log);
    if (blocker) {
      return `${capitalized(action)} on ${sel} did not happen: ${clipText(blocker, 50)} is covering it. Dismiss that first (its close or accept button, or Escape), then retry.`;
    }
    if (/element is not visible/.test(log)) {
      return `${sel} is on the page but hidden. Open or scroll to the part of the page that shows it, then retry.`;
    }
    if (/element is not enabled/.test(log)) {
      return `${sel} is disabled. Do what enables it first, such as filling the required fields, then retry.`;
    }
    // Playwright waits for "editable" only on a field that takes text, and
    // reports "not editable" when that field is read-only (`readonly`, or
    // `aria-readonly` on a textbox); an element that takes no text fails
    // at once with a different error.
    if (/element is not editable/.test(log)) {
      return `${sel} is read-only, so it cannot be typed into. Do what makes it editable first, if the page has such a step; otherwise target another field.`;
    }
    if (method === "waitForSelector") {
      const found = /^\s*(?:- |\d+ × )locator resolved to (hidden|visible|(\d+) elements)\b/m.exec(log);
      const longer = "raise timeout_ms if the page needs longer.";
      if (!found) return `No element matches ${sel} after ${ms} ms. Check the selector against dom.summary, or ${longer}`;
      if (/^\s*- waiting for .* to be hidden$/m.test(log)) return `${sel} is still visible after ${ms} ms. Look at what keeps it there, or ${longer}`;
      if (found[1] !== "visible") {
        const which = found[2] ? `The first of ${found[2]} elements ${sel} matches` : sel;
        const other = ctx.action ? 'wait with state: "attached"' : "wait for something else";
        return `${which} is on the page, but still hidden or empty after ${ms} ms. Do what shows it first, or ${other}.`;
      }
    }
    if (matchedNothing(log)) {
      return `No element matches ${sel} after ${ms} ms. Check the selector against dom.summary; if the element appears later, add a wait_for step first.`;
    }
    return `${capitalized(action)} on ${sel} timed out after ${ms} ms. Retry once; if it fails again, check the selector against dom.summary.`;
  }

  return null;
}

/**
 * Describe a failure so its first line says what happened, whether a retry
 * can help, and what to do next. See the module comment for the layout.
 */
export function describeError(err: unknown, ctx: ErrorContext = {}): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = cleanMessage(raw);
  // Already described (here, or by the browser launcher, which writes the
  // same layout): keep it, so describing twice changes nothing.
  if (/^Detail: /m.test(cleaned)) return clipFirstLine(cleaned);
  const summary =
    err instanceof UnconfirmedKeyError
      ? `The key press did not finish within ${err.limitMs} ms, ${MAY_HAVE_TAKEN_EFFECT}`
      : (modelErrorSummary(err, raw) ??
        summarize(raw.replace(ANSI_PATTERN, ""), callLog(raw), ctx, sentBeforeTimeout(err), err instanceof Error ? simulated.get(err) : undefined));
  if (summary) {
    const said = browserWords(cleaned);
    const detail = `${firstLine(cleaned)}${said && `. The browser said: ${said}`}`;
    const head = clipText(summary, ERROR_LINE_MAX);
    return detail ? `${head}\nDetail: ${clipText(detail, 300)}` : head;
  }
  const [head = "", ...rest] = cleaned.split("\n").filter((l) => l.trim().length > 0);
  return [clipText(head.trim(), ERROR_LINE_MAX), ...rest].join("\n");
}
