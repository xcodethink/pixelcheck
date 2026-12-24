/**
 * Console errors, uncaught page errors and failed requests, kept within
 * limits as they arrive.
 *
 * A page in an error loop (a component that fails on every render) logs
 * thousands of errors a second. Kept in full, one `see` replied with about
 * 5 MB and a 15-second `act` with about 90 MB, and the server's memory grew
 * by more than a gigabyte. So:
 *
 *   - the first {@link CONSOLE_ERRORS_KEPT} distinct errors are kept; a
 *     repeat of one already kept, and anything after the limit, is only
 *     counted;
 *   - each kept entry's text and location are cut to
 *     {@link CONSOLE_ERROR_MAX_CHARS} characters, marked with "…";
 *   - the count covers every error, kept or not. The primitives report it
 *     as `console.errors_count`, so a reply with fewer `errors` than
 *     `errors_count` says that some were left out.
 *
 * Every kept entry passes through {@link redactConsoleError} first, as
 * before.
 */

import type { Frame, Page, Request } from "playwright";

import { redactConsoleError } from "./console-redaction.js";
import type { ConsoleError } from "./types.js";

/** How many distinct errors are kept. */
export const CONSOLE_ERRORS_KEPT = 50;

/** How long a kept entry's text and location may be. */
export const CONSOLE_ERROR_MAX_CHARS = 1000;

function clip(text: string): string {
  if (text.length <= CONSOLE_ERROR_MAX_CHARS) return text;
  // Do not leave half of a surrogate pair at the cut.
  const code = text.charCodeAt(CONSOLE_ERROR_MAX_CHARS - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? CONSOLE_ERROR_MAX_CHARS - 1 : CONSOLE_ERROR_MAX_CHARS;
  return `${text.slice(0, end)}…`;
}

/** Keeps errors within the limits above and counts all of them. */
export class ConsoleErrorLog {
  /** The kept entries, in arrival order. Callers may hold this array: it fills in place. */
  readonly entries: ConsoleError[] = [];
  private readonly seen = new Set<string>();
  private total = 0;

  /** Every error added, kept or not. */
  get count(): number {
    return this.total;
  }

  add(entry: ConsoleError): void {
    this.total++;
    if (this.entries.length >= CONSOLE_ERRORS_KEPT) return;
    // A repeat is recognised by its own text, before redaction; only a
    // kept entry is redacted, so a flood costs one lookup per error.
    const key = [
      entry.type,
      entry.text.slice(0, CONSOLE_ERROR_MAX_CHARS * 4),
      (entry.location ?? "").slice(0, CONSOLE_ERROR_MAX_CHARS * 4),
    ].join("\u0000");
    if (this.seen.has(key)) return;
    this.seen.add(key);
    // Redact the whole text, then cut it: a cut first could leave part of
    // a credential that no longer matches the redaction patterns.
    const redacted = redactConsoleError(entry);
    this.entries.push({
      ...redacted,
      text: clip(redacted.text),
      ...(redacted.location === undefined ? {} : { location: clip(redacted.location) }),
    });
  }
}

const logs = new WeakMap<ConsoleError[], ConsoleErrorLog>();

/** A log whose `entries` array {@link consoleErrorCount} can look up. */
export function newConsoleErrorLog(): ConsoleErrorLog {
  const log = new ConsoleErrorLog();
  logs.set(log.entries, log);
  return log;
}

/**
 * How many errors arrived while `list` was being filled, kept or not. For a
 * list that no log fills, its length.
 */
export function consoleErrorCount(list: ConsoleError[]): number {
  return logs.get(list)?.count ?? list.length;
}

/**
 * Pass `add` each console error, failed `console.assert`, uncaught page
 * error and failed request of `page`, as it happens, counting each problem
 * once.
 *
 * Chromium reports one failed request up to three times: as the failed
 * request; as the console message "Failed to load resource: …", whose
 * location is the request's address; and, when the CORS policy blocked
 * it, as the console message "Access to fetch at '<address>' from origin …
 * has been blocked by CORS policy …". A script that answers 404 gives the
 * first two (the request fails as `net::ERR_ABORTED`), an address that
 * refuses the connection the first two in the other order, a blocked
 * request all three. The first of them to arrive is passed on; the others
 * for the same address are dropped. A request that failed again sends its
 * reports again, so each failure is still counted.
 *
 * A request still loading when its frame, or a frame holding it, starts a
 * navigation is cancelled with `net::ERR_ABORTED`. That belongs to the
 * document the navigation left, not to the page the call returns, so it is
 * dropped.
 */
export function listenForConsoleErrors(page: Pick<Page, "on">, add: (entry: ConsoleError) => void): void {
  const reports = new FailureReports();
  const navigations = new Navigations();
  page.on("console", (msg) => {
    const type = msg.type();
    if (type !== "error" && type !== "assert") return;
    const text = msg.text();
    const location = msg.location()?.url;
    const failed = type === "error" ? failedAddress(text, location) : undefined;
    if (failed) {
      if (reports.matches(failed.url, failed.kind)) return;
      reports.open(failed.url, failed.kind);
    }
    add({
      type: "console",
      // As DevTools shows it; the message alone reads like any other log line.
      text: type === "assert" ? `Assertion failed: ${text}` : text,
      location,
      timestamp: new Date().toISOString(),
    });
  });
  page.on("pageerror", (err) => {
    add({
      type: "pageerror",
      text: err.message,
      location: err.stack,
      timestamp: new Date().toISOString(),
    });
  });
  page.on("request", (req) => navigations.sent(req));
  page.on("requestfailed", (req) => {
    const errorText = req.failure()?.errorText ?? "unknown";
    const url = req.url();
    if (reports.matches(url, FAILED_REQUEST)) return;
    if (errorText === "net::ERR_ABORTED" && navigations.left(req)) return;
    reports.open(url, FAILED_REQUEST);
    add({
      type: "requestfailed",
      text: `${errorText} ${url}`,
      timestamp: new Date().toISOString(),
    });
  });
}

/** The kinds of report Chromium gives for one failed request, one bit each. */
const FAILED_REQUEST = 1;
const LOAD_MESSAGE = 2;
const CORS_MESSAGE = 4;
const EVERY_REPORT = FAILED_REQUEST | LOAD_MESSAGE | CORS_MESSAGE;

const CORS_BLOCKED = /^Access to .+? at '([^']+)'(?: \(redirected from '[^']*'\))? from origin '[^']*' has been blocked by CORS policy/;

/** The address a console error reports as failed to load, and how it says so. */
function failedAddress(text: string, location: string | undefined): { url: string; kind: number } | undefined {
  if (location && text.startsWith("Failed to load resource:")) return { url: location, kind: LOAD_MESSAGE };
  const cors = CORS_BLOCKED.exec(text);
  return cors ? { url: cors[1]!, kind: CORS_MESSAGE } : undefined;
}

/** How many addresses, and failures of one address, are kept to match reports. */
const ADDRESSES_KEPT = 200;
const FAILURES_KEPT_PER_ADDRESS = 20;

/**
 * The recent failures of each address, each as the set of reports already
 * seen for it. Bounded, so a page that fails thousands of requests does
 * not grow it; reports of one failure arrive within moments of each other.
 */
class FailureReports {
  private readonly failures = new Map<string, number[]>();

  /** True when `kind` is a further report of a failure already reported, and records it. */
  matches(url: string, kind: number): boolean {
    const key = addressKey(url);
    const seen = this.failures.get(key);
    const i = seen?.findIndex((reported) => (reported & kind) === 0) ?? -1;
    if (!seen || i < 0) return false;
    seen[i] = seen[i]! | kind;
    if (seen[i] === EVERY_REPORT) seen.splice(i, 1);
    if (seen.length === 0) this.failures.delete(key);
    return true;
  }

  /** A new failure of `url`, first reported as `kind`. */
  open(url: string, kind: number): void {
    const key = addressKey(url);
    const seen = this.failures.get(key) ?? [];
    seen.push(kind);
    if (seen.length > FAILURES_KEPT_PER_ADDRESS) seen.shift();
    // Re-inserted, so the oldest address is the first one in the map.
    this.failures.delete(key);
    this.failures.set(key, seen);
    if (this.failures.size > ADDRESSES_KEPT) this.failures.delete(this.failures.keys().next().value!);
  }
}

/** An address as the reports name it: without a fragment, and cut as kept entries are. */
function addressKey(url: string): string {
  const hash = url.indexOf("#");
  return (hash < 0 ? url : url.slice(0, hash)).slice(0, CONSOLE_ERROR_MAX_CHARS * 4);
}

/**
 * Which requests a navigation has left behind. Each navigation request a
 * frame sends starts a new document in it; a request notes, when it is
 * sent, which document its frame and each frame holding it are on. Counted
 * from the navigation request, not from the new document's commit: Chromium
 * cancels the old document's requests before Playwright reports the commit.
 */
class Navigations {
  private readonly documents = new WeakMap<Frame, number>();
  private readonly sentFrom = new WeakMap<Request, Array<[Frame, number]>>();

  sent(req: Request): void {
    try {
      const frame = req.frame();
      if (req.isNavigationRequest()) this.documents.set(frame, this.document(frame) + 1);
      const from: Array<[Frame, number]> = [];
      for (let f: Frame | null = frame; f; f = f.parentFrame()) from.push([f, this.document(f)]);
      this.sentFrom.set(req, from);
    } catch {
      // A service worker's request has no frame. Its failures are counted.
    }
  }

  /** True when a frame the request was sent from has navigated since. */
  left(req: Request): boolean {
    return this.sentFrom.get(req)?.some(([frame, doc]) => this.document(frame) !== doc) ?? false;
  }

  private document(frame: Frame): number {
    return this.documents.get(frame) ?? 0;
  }
}
