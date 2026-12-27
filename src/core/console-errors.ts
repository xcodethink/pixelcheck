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

import { browserNameOf, isAborted } from "./browser/browser-name.js";
import { redactConsoleError } from "./console-redaction.js";
import { isProxyChallenge } from "./net-guard/challenge.js";
import { isAboutIcon, ownMessage, readArguments, ReportedFailures, statusMessage, unreadArguments } from "./firefox-console.js";
import { removableListeners } from "./removable-listeners.js";
import type { ConsoleError } from "./types.js";
import { StoppedRequests } from "./webkit-console.js";
import { withoutFragment } from "./without-fragment.js";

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

  /**
   * Add an error. When its text does not say yet what the error is, it is
   * kept even beside one that reads the same. Returns what puts the text that
   * does in its place, once that is known; an entry that then turns out to
   * repeat another one is taken out again. So is one that turns out to be no
   * problem of the page, and is not counted either.
   */
  add(entry: ConsoleError, textIsFinal = true): CorrectText {
    this.total++;
    const uncount: CorrectText = (text) => {
      if (text === undefined) this.total--;
    };
    if (this.entries.length >= CONSOLE_ERRORS_KEPT) return uncount;
    if (textIsFinal && !this.isNew(entry)) return uncount;
    const kept = shown(entry);
    this.entries.push(kept);
    return (text) => {
      if (text === undefined) {
        uncount(text);
        this.seen.delete(keyOf(entry));
        if (this.entries.includes(kept)) this.entries.splice(this.entries.indexOf(kept), 1);
        return;
      }
      if (!this.entries.includes(kept)) return;
      const corrected = { ...entry, text };
      if (this.isNew(corrected)) Object.assign(kept, shown(corrected));
      else this.entries.splice(this.entries.indexOf(kept), 1);
    };
  }

  /**
   * A repeat is recognised by its own text, before redaction; only a kept
   * entry is redacted, so a flood costs one lookup per error.
   */
  private isNew(entry: ConsoleError): boolean {
    const key = keyOf(entry);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }
}

function keyOf(entry: ConsoleError): string {
  return [
    entry.type,
    entry.text.slice(0, CONSOLE_ERROR_MAX_CHARS * 4),
    (entry.location ?? "").slice(0, CONSOLE_ERROR_MAX_CHARS * 4),
  ].join("\u0000");
}

/** Puts another text in place of the one an error was added with; undefined takes the error back. */
export type CorrectText = (text: string | undefined) => void;

/** What {@link listenForConsoleErrors} passes each error to: {@link ConsoleErrorLog.add}, or what does as much. */
export type AddError = (entry: ConsoleError, textIsFinal?: boolean) => CorrectText | void;

/** `entry` as it is kept. */
function shown(entry: ConsoleError): ConsoleError {
  // Redact the whole text, then cut it: a cut first could leave part of
  // a credential that no longer matches the redaction patterns.
  const redacted = redactConsoleError(entry);
  return {
    ...redacted,
    text: clip(redacted.text),
    ...(redacted.location === undefined ? {} : { location: clip(redacted.location) }),
  };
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
 * has been blocked by CORS policy …". Which of them it gives depends on how
 * the request failed:
 *
 *   - a network error (a refused connection, a request blocked by an
 *     extension): the failed request, then "Failed to load resource:
 *     net::<error>";
 *   - the CORS policy: the CORS message, the failed request
 *     (`net::ERR_FAILED`), then "Failed to load resource: net::ERR_FAILED";
 *   - an HTTP error status: "Failed to load resource: the server responded
 *     with a status of …", and for a script or a stylesheet, which Chromium
 *     then stops loading, the failed request (`net::ERR_ABORTED`). A fetch,
 *     an XHR or an image that answers 404 gives only the message;
 *   - a request the page or the browser cancelled: only the failed request
 *     (`net::ERR_ABORTED`).
 *
 * The first report of a failure is passed on and the others are dropped. A
 * report joins only a failure of the same address that failed the same way
 * and has not had that kind of report yet; a request that answered an error
 * status is matched to its own failure. A failure takes no more reports once
 * it has all it will get, so another failure of the same address is counted
 * again, whatever reports it gets.
 *
 * A request still loading when its frame, or a frame holding it, starts a
 * navigation is cancelled with `net::ERR_ABORTED`. That belongs to the
 * document the navigation left, not to the page the call returns, so it is
 * dropped. A navigation that does not replace the document (a download, a
 * 204 or 205 response, one the page stopped) leaves nothing behind. A
 * request cancelled while such a navigation still waits for its response is
 * dropped all the same: until then, it cannot be told from one that will.
 *
 * Firefox reports other things, in another way (firefox-console.ts), and
 * WebKit more about a request that the CORS policy blocked (webkit-console.ts).
 *
 * Returns a function that stops listening.
 */
export function listenForConsoleErrors(target: Pick<Page, "on">, add: AddError): () => void {
  const page = removableListeners(target);
  const reports = new FailureReports();
  const navigations = new Navigations();
  const browser = browserNameOf(target as Partial<Page>);
  const firefox = browser === "firefox" ? new ReportedFailures() : undefined;
  const webkit = browser === "webkit" ? new StoppedRequests() : undefined;
  const cancelled = firefox || webkit ? new CancelledRequests() : undefined;
  let reads = 0;
  page.on("console", (msg) => {
    const type = msg.type();
    if (type !== "error" && type !== "assert") return;
    let text = msg.text();
    let location = msg.location()?.url;
    if (firefox) {
      const own = ownMessage(text);
      if (own) {
        if (isAboutIcon(own) || firefox.covers(own.text)) return;
        text = own.text;
        location = own.file ?? location;
      } else if (reads < OBJECTS_READ) {
        const args = unreadArguments(msg);
        if (args) {
          reads++;
          const prefix = type === "assert" ? "Assertion failed: " : "";
          const correct = add({ type: "console", text: prefix + text, location, timestamp: new Date().toISOString() }, false);
          void readArguments(args).then(
            (read) => correct?.(prefix + read),
            () => undefined,
          );
          return;
        }
      }
    }
    if (webkit && type === "error" && !location) {
      if (webkit.covers(text)) return;
      if (webkit.isReason(text)) {
        webkit.add(text, add({ type: "console", text, location, timestamp: new Date().toISOString() }, false) ?? undefined);
        return;
      }
    }
    const failed = type === "error" ? failedAddress(text, location) : undefined;
    if (failed && reports.further(failed.url, failed.kind, failed.error)) return;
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
  page.on("request", (req) => {
    reports.sent(req);
    navigations.sent(req);
    if (req.isNavigationRequest()) cancelled?.navigating((earlier) => navigations.left(earlier));
  });
  page.on("response", (res) => {
    if (res.status() < 400 || (firefox && isProxyChallenge(res))) return;
    // Chromium writes "the server responded with a status of …" for each of these.
    const request = res.request();
    reports.answered(request);
    if (!firefox) return;
    const location = request.url();
    reports.further(location, LOAD_MESSAGE, HTTP_STATUS, request);
    const correct = add({ type: "console", text: statusMessage(res), location, timestamp: new Date().toISOString() });
    firefox.add(location, correct ?? undefined);
  });
  page.on("requestfinished", (req) => reports.finished(req));
  page.on("requestfailed", (req) => {
    const errorText = req.failure()?.errorText ?? "unknown";
    const url = req.url();
    const aborted = isAborted(errorText);
    if (aborted) navigations.abandoned(req);
    // Aborted after an error status, the request was reported by the status
    // message; aborted otherwise, it has no other report.
    if (reports.further(url, FAILED_REQUEST, aborted ? HTTP_STATUS : errorText, req)) return;
    if (aborted && navigations.left(req)) return;
    if (webkit?.failed(url, errorText)) return;
    const correct = add({
      type: "requestfailed",
      text: `${errorText} ${url}`,
      timestamp: new Date().toISOString(),
    });
    firefox?.add(url, correct ?? undefined);
    if (aborted) cancelled?.add(req, () => correct?.(undefined));
  });
  return page.removeAll;
}

/** How many logged objects are read from a page of Firefox. One in an error loop logs thousands a second. */
const OBJECTS_READ = 200;

/** The kinds of report Chromium gives for one failed request, one bit each. */
const FAILED_REQUEST = 1;
const LOAD_MESSAGE = 2;
const CORS_MESSAGE = 4;
/** A failure that has had these two has had every report it gets: a CORS message comes before them. */
const LAST_REPORTS = FAILED_REQUEST | LOAD_MESSAGE;

/** How a failure failed: the network error, as Chromium names it, or this. */
const HTTP_STATUS = "HTTP error status";

const LOAD_FAILED = "Failed to load resource: ";
const STATUS_FAILED = `${LOAD_FAILED}the server responded with a status of `;
const CORS_BLOCKED = /^Access to .+? at '([^']+)'(?: \(redirected from '[^']*'\))? from origin '[^']*' has been blocked by CORS policy/;
/** WebKit's message for a beacon that did not arrive, which comes before the failed request as well. */
const BEACON_FAILED = /^Beacon API cannot load (\S+)\. (.+)$/;

/** The address a console error reports as failed to load, how it says so, and how the load failed. */
function failedAddress(
  text: string,
  location: string | undefined,
): { url: string; kind: number; error: string } | undefined {
  if (location && text.startsWith(LOAD_FAILED)) {
    const error = text.startsWith(STATUS_FAILED) ? HTTP_STATUS : text.slice(LOAD_FAILED.length);
    return { url: location, kind: LOAD_MESSAGE, error };
  }
  const cors = CORS_BLOCKED.exec(text);
  // A request the CORS policy blocked fails with net::ERR_FAILED.
  if (cors) return { url: cors[1]!, kind: CORS_MESSAGE, error: "net::ERR_FAILED" };
  const beacon = BEACON_FAILED.exec(text);
  return beacon ? { url: beacon[1]!, kind: CORS_MESSAGE, error: beacon[2]! } : undefined;
}

/** Chromium's and WebKit's message for a WebSocket that did not open; its location is the script's, not the address's. */
const WEBSOCKET_FAILED = /^WebSocket connection to '([^']+)' failed/;

/** The address a browser's own console message says failed to load, if it is such a message. */
export function addressOfFailure(text: string, location: string | undefined): string | undefined {
  return failedAddress(text, location)?.url ?? WEBSOCKET_FAILED.exec(text)?.[1];
}

/** The address a kept entry says failed, whichever of the browser's reports it was made from. */
export function failedAddressOf(entry: ConsoleError): string | undefined {
  // After the reason, which WebKit gives in words.
  if (entry.type === "requestfailed") return /\s(\S+)$/.exec(entry.text)?.[1];
  return entry.type === "console" ? addressOfFailure(entry.text, entry.location) : undefined;
}

/** How many addresses, and failures of one address, are kept to match reports. */
const ADDRESSES_KEPT = 200;
const FAILURES_KEPT_PER_ADDRESS = 20;

/** One failure of an address. */
interface Failure {
  /** The kinds of report seen for it; none yet for a request that has only answered an error status. */
  reports: number;
  /** How it failed. */
  error: string;
  /** The request, for one that answered an error status. */
  request?: Request;
  /** For one without a request: how many requests had been sent when it was first reported. */
  openedAt?: number;
}

/**
 * The recent failures of each address that may still get a report.
 * Bounded, so a page that fails thousands of requests does not grow it.
 */
class FailureReports {
  private readonly failures = new Map<string, Failure[]>();
  private sentCount = 0;
  private readonly sentAt = new WeakMap<Request, number>();

  /** `request` was sent: a failure first reported before then is not its failure. */
  sent(request: Request): void {
    this.sentAt.set(request, ++this.sentCount);
  }

  /** `request` answered an HTTP error status, which a status message, and perhaps its failure, will report. */
  answered(request: Request): void {
    this.open(request.url(), { reports: 0, error: HTTP_STATUS, request });
  }

  /** `request` finished loading: if it answered an error status, the status message was its only report. */
  finished(request: Request): void {
    const key = addressKey(request.url());
    const i = this.failures.get(key)?.findIndex((failure) => failure.request === request) ?? -1;
    if (i >= 0) this.close(key, i);
  }

  /**
   * True when this report is a further report of a failure already
   * reported; records it either way. A failed request that answered an
   * error status joins its own failure. Any other report joins the oldest
   * failure of the address that failed the same way and has not had this
   * kind of report: a console message, which does not say which request it
   * is about, any of them; a failed request none that belongs to another
   * request, nor one first reported before the request was sent (a status
   * message that came after its request finished, or a page's own message
   * that reads like one, would otherwise take a later cancelled request
   * for its failure).
   */
  further(url: string, kind: number, error: string, request?: Request): boolean {
    const key = addressKey(url);
    const list = this.failures.get(key) ?? [];
    let i = request ? list.findIndex((failure) => failure.request === request) : -1;
    if (i < 0) {
      i = list.findIndex(
        (failure) =>
          failure.error === error &&
          (failure.reports & kind) === 0 &&
          !(request && (failure.request || this.sentSince(request, failure))),
      );
    }
    if (i < 0) {
      // A request cancelled without an error status gets no other report.
      if (kind !== FAILED_REQUEST || error !== HTTP_STATUS) this.open(url, { reports: kind, error, openedAt: this.sentCount });
      return false;
    }
    const failure = list[i]!;
    const reported = failure.reports !== 0;
    failure.reports |= kind;
    if ((failure.reports & LAST_REPORTS) === LAST_REPORTS) this.close(key, i);
    return reported;
  }

  /** True when `request` was sent after `failure` was first reported. */
  private sentSince(request: Request, failure: Failure): boolean {
    const at = this.sentAt.get(request);
    return at !== undefined && failure.openedAt !== undefined && at > failure.openedAt;
  }

  private open(url: string, failure: Failure): void {
    const key = addressKey(url);
    const list = this.failures.get(key) ?? [];
    list.push(failure);
    if (list.length > FAILURES_KEPT_PER_ADDRESS) list.shift();
    // Re-inserted, so the oldest address is the first one in the map.
    this.failures.delete(key);
    this.failures.set(key, list);
    if (this.failures.size > ADDRESSES_KEPT) this.failures.delete(this.failures.keys().next().value!);
  }

  private close(key: string, i: number): void {
    const list = this.failures.get(key)!;
    list.splice(i, 1);
    if (list.length === 0) this.failures.delete(key);
  }
}

/** An address as the reports name it: without a fragment, and cut as kept entries are. */
function addressKey(url: string): string {
  return withoutFragment(url).slice(0, CONSOLE_ERROR_MAX_CHARS * 4);
}

/** How many navigations of one frame are kept to tell which requests they left behind. */
const NAVIGATIONS_KEPT = 20;

/**
 * Which requests a navigation has left behind. Each navigation request a
 * frame sends may start a new document in it; a request notes, when it is
 * sent, how many its frame and each frame holding it have sent. Counted
 * from the navigation request, not from the new document's commit: Chromium
 * cancels the old document's requests before Playwright reports the commit.
 *
 * A navigation request that fails with net::ERR_ABORTED started no
 * document: a download, a 204 or 205 response, a navigation the page
 * stopped or a later one replaced. It no longer counts, nor do the
 * redirects that led to it. (When the request of a document that did start
 * is cut short that way, Chromium has already cancelled the requests of the
 * document before it.) One that fails another way shows an error page,
 * which does replace the document.
 */
class Navigations {
  /** How many navigation requests each frame has sent. */
  private readonly sentCount = new WeakMap<Frame, number>();
  /** For each frame, the numbers in that count of its navigations that have not failed with net::ERR_ABORTED, in order. */
  private readonly starting = new WeakMap<Frame, number[]>();
  /** Each navigation request's frame and number. */
  private readonly navigations = new WeakMap<Request, [Frame, number]>();
  private readonly sentFrom = new WeakMap<Request, Array<[Frame, number]>>();

  sent(req: Request): void {
    try {
      const frame = req.frame();
      if (req.isNavigationRequest()) {
        const n = this.count(frame) + 1;
        this.sentCount.set(frame, n);
        const starting = this.starting.get(frame) ?? [];
        starting.push(n);
        if (starting.length > NAVIGATIONS_KEPT) starting.shift();
        this.starting.set(frame, starting);
        this.navigations.set(req, [frame, n]);
      }
      const from: Array<[Frame, number]> = [];
      for (let f: Frame | null = frame; f; f = f.parentFrame()) from.push([f, this.count(f)]);
      this.sentFrom.set(req, from);
    } catch {
      // A service worker's request has no frame. Its failures are counted.
    }
  }

  /** `req` failed with net::ERR_ABORTED. If it was a navigation, it started no document. */
  abandoned(req: Request): void {
    for (let r: Request | null = req; r && this.navigations.has(r); r = r.redirectedFrom()) {
      const [frame, n] = this.navigations.get(r)!;
      const starting = this.starting.get(frame);
      const i = starting?.indexOf(n) ?? -1;
      if (i >= 0) starting!.splice(i, 1);
    }
  }

  /** True when a frame the request was sent from has, since, sent a navigation that started or may still start a document. */
  left(req: Request): boolean {
    return this.sentFrom.get(req)?.some(([frame, n]) => (this.starting.get(frame)?.at(-1) ?? 0) > n) ?? false;
  }

  private count(frame: Frame): number {
    return this.sentCount.get(frame) ?? 0;
  }
}

/**
 * How soon after them the navigation is reported: about 1 ms in WebKit, up to
 * 50 ms in Firefox, and more than 250 ms in Firefox on a busy Windows machine.
 */
const NAVIGATION_FOLLOWS_MS = 1_000;
const CANCELLED_KEPT = 1000;

/**
 * Firefox and WebKit cancel the requests of a page that is left before they
 * report the navigation, where Chromium does it afterwards. So a cancelled
 * request is reported, and taken back when the navigation follows.
 */
class CancelledRequests {
  private recent: Array<{ request: Request; at: number; takeBack: () => void }> = [];

  /** `request` was cancelled and reported; `takeBack` undoes the report. */
  add(request: Request, takeBack: () => void): void {
    const at = performance.now();
    this.recent = this.recent.filter((r) => r.at >= at - NAVIGATION_FOLLOWS_MS).slice(1 - CANCELLED_KEPT);
    this.recent.push({ request, at, takeBack });
  }

  /** A navigation was sent; `left` says whether it leaves a request's page. */
  navigating(left: (request: Request) => boolean): void {
    const since = performance.now() - NAVIGATION_FOLLOWS_MS;
    this.recent = this.recent.filter(({ request, at, takeBack }) => {
      if (at < since) return false;
      if (!left(request)) return true;
      takeBack();
      return false;
    });
  }
}
