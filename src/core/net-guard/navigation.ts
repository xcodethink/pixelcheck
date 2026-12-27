/**
 * Open a page's document, and fail when the network guard refused it.
 *
 * A URL a tool is given passes the URL check, but the document can still
 * lead somewhere the guard refuses: a redirect to the cloud metadata
 * endpoint, to another port on this machine, or to a private address, or a
 * page that sends the browser there itself once it has loaded (a meta
 * refresh, or a script setting `location`). The guard refuses that request,
 * and the browser shows what it got instead: for plain http, the guard's
 * own 403 page; for https, an error page. Before this check, the 403 page
 * passed for the site's content: the call said `status: ok`, and the
 * guard's own refusal came back as the page's text.
 *
 * `gotoChecked` navigates like `page.goto`, and from then on follows the
 * page's top-level navigations. Inside a guard scope, when the guard
 * refused one of them, it leaves the page (about:blank) and throws a
 * {@link GuardRefusedPageError} that says which address was refused:
 * `gotoChecked` itself for a refusal during the navigation, and
 * {@link throwIfGuardRefused} for one while the page settles, which the
 * callers run before they read the page. When the upstream proxy could not
 * carry the document (it is down, or the guard cannot chain it), they throw
 * an {@link UpstreamProxyError} that names the proxy, instead of the
 * browser's tunnel error or an empty 502 page that blamed the address.
 * When a plain http site did not answer (the guard could not connect to
 * it, or it closed the connection), they throw a {@link NoAnswerError},
 * where the browser would have shown the guard's 502 as the page.
 * Outside a guard scope `gotoChecked` is `page.goto`.
 *
 * In both cases it tries once more when the browser's own error page got in
 * the way: Chromium shows one for an address that failed to open, and while
 * that is still arriving the next navigation fails, whatever its address.
 *
 * The pages of a scope can also be held to some sites (page-sites.ts): a
 * browser session's list, or the few that WebKit opens. A navigation to any
 * other site is cancelled, and the same two functions throw a
 * {@link RefusedSiteError} for it. The tab then still has the page it had, and
 * keeps it. The browser is not asked about every way there: in Chromium not
 * about a page it had fetched ahead because the site told it to (speculation
 * rules), in WebKit not about a redirect. Such a page is left as soon as it
 * opens, and a new tab with it is closed.
 *
 * Only the guard's own records count, matched to the page's own top-level
 * navigation: a site that sends the guard's headers itself changes nothing,
 * because the guard has no record of refusing it, and a refusal or failure
 * of something else the page asked for (a fetch, an image) is not blamed
 * for a navigation that failed for its own reasons.
 */
import type { Frame, Page, Request, Response } from "playwright";

import { browserNameOf, errorPageOf } from "../browser/browser-name.js";
import { withCause } from "../failed-load.js";
import { DroppedPageError, gotoUnlessDropped, type OnStay } from "../goto-dropped.js";
import {
  CLASS_TEXT,
  NO_ANSWER_HEADER,
  UNRESOLVED_HEADER,
  UNSUPPORTED_UPSTREAM,
  type BlockedRequest,
  type FailedRequest,
} from "./proxy.js";
import { upstreamFix, whereSet } from "./upstream-fix.js";
import {
  clipTarget,
  guardRecordLatest,
  guardRecordMark,
  guardRecordsDroppedSince,
  guardRecordSince,
  type GuardRecordMark,
} from "./records.js";
import type { PageSites } from "./page-sites.js";
import { currentNetGuard, type NetGuardScope } from "./scope.js";

/** How a refused or failed tunnel shows up in Chromium and Firefox: the guard answered 403 or 502, or closed it. */
const REFUSED_TUNNEL = new RegExp(
  [
    "net::ERR_(TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE|CONNECTION_CLOSED|CONNECTION_RESET|SSL_PROTOCOL_ERROR)\\b",
    // Firefox
    "\\bNS_ERROR_(PROXY_FORBIDDEN|PROXY_BAD_GATEWAY|NET_RESET)\\b",
  ].join("|"),
);

/**
 * Whether `text`, the browser's word for a request that failed, can mean a
 * tunnel the guard refused or could not open. WebKit has words of its own on
 * each system, some of them for any failure, so there the guard's records
 * decide alone.
 */
function mayBeTunnel(page: Partial<Pick<Page, "context">>, text: string): boolean {
  return REFUSED_TUNNEL.test(text) || (browserNameOf(page) === "webkit" && !/Timeout \d+ms exceeded/.test(text));
}

const MAX_PLACE_CHARS = 60;
const MAX_URL_CHARS = 80;
/** Chromium follows at most 20 redirects; later top-level hops are not this navigation's. */
const MAX_HOPS = 21;

export class GuardRefusedPageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardRefusedPageError";
  }
}

export class UpstreamProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamProxyError";
  }
}

/** The page's name did not resolve, so the guard had nothing to connect to. */
export class UnresolvedHostError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnresolvedHostError";
  }
}

/**
 * The site did not answer a plain http document: the guard could not
 * connect to it, it closed the connection or did not answer in time, or
 * its answer could not be passed on.
 */
export class NoAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NoAnswerError";
  }
}

/** The page was to go to a site that its session, or WebKit, does not open. */
export class RefusedSiteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedSiteError";
  }
}

/**
 * Whether `err` says the page went where the guard refused, or where the
 * upstream proxy, DNS or the site itself gave no answer: what was read of
 * the page after that may be the guard's own answer, not the page. Or that
 * it was to go to a site that is not opened here: then what was read is not
 * the page the call was after.
 */
export function isGuardStop(err: unknown): boolean {
  return (
    err instanceof GuardRefusedPageError ||
    err instanceof UpstreamProxyError ||
    err instanceof UnresolvedHostError ||
    err instanceof NoAnswerError ||
    err instanceof RefusedSiteError
  );
}

/** The page methods the watch uses; a Playwright `Page` has them all. */
type WatchedPage = Pick<Page, "goto" | "on" | "mainFrame" | "close"> & Partial<Pick<Page, "context">>;

/** What `gotoPastErrorPage` uses: a page that has only `goto` is opened as it is. */
type OpenablePage = Pick<Page, "goto"> & Partial<Pick<Page, "on" | "off" | "mainFrame" | "waitForURL" | "url" | "evaluate" | "context">>;

/** The page was to go to a site that is not opened here. `left` is there when it did go: it settles once the tab has left it. */
interface SiteStop {
  kind: "site";
  url: string;
  left?: Promise<void>;
}

/** Why a top-level navigation did not open: the guard refused it, the upstream proxy could not carry it, or the site was not there to answer. */
type Stop =
  | { kind: "refused"; entry: BlockedRequest; detail: string }
  | { kind: "failed"; entry: FailedRequest; detail: string }
  | { kind: "unresolved"; host: string; detail: string }
  | { kind: "unanswered"; host: string; reason: string; detail: string }
  | { kind: "pushedOut"; target: string; detail: string }
  | SiteStop;

/** The page's navigation since the last `gotoChecked`. */
interface Landing {
  scope: NetGuardScope;
  /** The URL the caller asked to open. */
  url: string;
  /**
   * Where the scope's refusals and failures stood when it began: older ones
   * are not this navigation's. A mark, not only a length, since the lists
   * stop growing once full and later records are found by number.
   */
  from: GuardRecordMark;
  fromFailed: GuardRecordMark;
  /** Top-level requests since it began: the URL, each redirect, and any navigation the page made. */
  hops: string[];
  stop?: Stop;
  /** The page opened this tab, and nothing has opened in it yet. */
  newTab?: boolean;
}

type Route = "self" | "redirect" | "sent";

/** How the page got to a refused place, as the start of the error's detail line. */
const ROUTE: Record<Route, string> = {
  self: "",
  redirect: "the page redirected there, and ",
  sent: "the page sent the browser there, and ",
};

/** How the page got to a place the proxy could not reach, after the fix in the detail line. */
const ROUTE_TO: Record<Route, string> = {
  self: "",
  redirect: "The page redirected to ",
  sent: "The page sent the browser to ",
};

const landings = new WeakMap<object, Landing>();
const watched = new WeakSet<object>();

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Where the refused request went: the origin of a URL, or `host:port` for a
 * tunnel. The path is left out: the page chose it, and it is not needed to
 * say what was refused. A long host is cut, never the scheme or the port,
 * so the message still says which port was refused.
 */
export function placeOf(target: string): string {
  if (!target.includes("://")) {
    const m = /^(.*):(\d+)$/.exec(target);
    return m ? clipHost("", m[1]!, `:${m[2]}`) : clip(target, MAX_PLACE_CHARS);
  }
  try {
    const u = new URL(target);
    return clipHost(`${u.protocol}//`, u.hostname, u.port ? `:${u.port}` : "");
  } catch {
    return clip(target, MAX_PLACE_CHARS);
  }
}

/** `prefix`, `host` and `suffix` in at most MAX_PLACE_CHARS, cutting only the host. */
function clipHost(prefix: string, host: string, suffix: string): string {
  return `${prefix}${clip(host, MAX_PLACE_CHARS - prefix.length - suffix.length)}${suffix}`;
}

/** How the guard records a plain request: origin and path, no query. */
function targetOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return undefined;
  }
}

/** How the guard records the tunnel an https URL opens: `host:port`. */
function tunnelOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return undefined;
    return `${u.hostname}:${u.port || 443}`;
  } catch {
    return undefined;
  }
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
}

function refusal(url: string, entry: BlockedRequest, detail: string): GuardRefusedPageError {
  const head =
    `Could not open ${clip(url, MAX_URL_CHARS)}: PixelCheck's network guard refused ` +
    `${placeOf(entry.target)} (${CLASS_TEXT[entry.cls]}), so there is no page to read. Retrying will not help.`;
  return new GuardRefusedPageError(`${head}\nDetail: ${detail}`);
}

/** A tunnel the guard refused or could not carry, whose record more refusals pushed out. */
function pushedOut(url: string, target: string, detail: string): GuardRefusedPageError {
  const head =
    `Could not open ${clip(url, MAX_URL_CHARS)}: PixelCheck's network guard refused ${placeOf(target)}, ` +
    "or its proxy could not carry it, so there is no page to read. The page had so many other requests " +
    "refused that the guard no longer holds the record of this one, which would say which.";
  return new GuardRefusedPageError(`${head}\nDetail: ${detail}`);
}

function proxyFailure(url: string, entry: FailedRequest, detail: string): UpstreamProxyError {
  const head = `Could not open ${clip(url, MAX_URL_CHARS)}: the proxy ${entry.via} ${entry.reason}.`;
  const setBy = whereSet(entry, "HTTPS_PROXY, HTTP_PROXY or ALL_PROXY");
  const fix =
    entry.reason === UNSUPPORTED_UPSTREAM
      ? `Set ${setBy} to an http:// or socks5:// proxy${entry.from === "persona" ? ", or none" : ", or name the host in NO_PROXY"}.`
      : (upstreamFix(entry) ?? `Check that the proxy (${setBy}) is running and reachable from this machine, then retry.`);
  return new UpstreamProxyError(`${head}\nDetail: ${fix} ${detail}`.trimEnd());
}

function unresolved(url: string, host: string, detail: string): UnresolvedHostError {
  const head =
    `Could not open ${clip(url, MAX_URL_CHARS)}: ${clip(host, MAX_URL_CHARS)} did not resolve to an address, ` +
    "so there is no page to read. Check the spelling, or retry if DNS was down.";
  return new UnresolvedHostError(detail ? `${head}\nDetail: ${detail}` : head);
}

function unanswered(url: string, host: string, reason: string, detail: string): NoAnswerError {
  const head =
    `Could not open ${clip(url, MAX_URL_CHARS)}: ${clip(host, MAX_URL_CHARS)} ${reason}, ` +
    "so there is no page to read. Check that the site is running, then retry.";
  return new NoAnswerError(detail ? `${head}\nDetail: ${detail}` : head);
}

/**
 * The page at `url` could not be opened, or, when it is not `opening`, was
 * there and tried to go on: to a site that is not one of `sites`.
 */
function refusedSite(sites: PageSites, url: string, { url: to, left }: SiteStop, opening: boolean): RefusedSiteError {
  sites.tell(to);
  const place = placeOf(to);
  const head =
    opening && !left
      ? `Could not open ${clip(url, MAX_URL_CHARS)}: ` +
        (targetOf(to) === targetOf(url) ? sites.cannotOpen(place) : `it led to ${place}, which ${sites.refusal}.`)
      : `The page ${left ? "went" : "tried to go"} to ${place}, which ${sites.refusal}, and was ${left ? "closed" : "stopped"}.`;
  const now = left ? "The tab is empty now. " : opening ? "" : "The tab still has the page it had. ";
  return new RefusedSiteError(`${head}\nDetail: ${now}${sites.list} ${sites.advice(place)}`);
}

/** What `sites` refused that no error has said, as sentences for the reply, once. */
export function untoldRefusals(sites: PageSites | undefined): string[] {
  const refused = sites?.takeUntold() ?? [];
  return [false, true].flatMap((opened) => {
    // Named by their address without the path, which the page chose.
    const places = refused
      .filter((r) => (r.opened === true) === opened)
      .map(({ url, newTab }) => `${placeOf(url)}${newTab ? ", in a new tab" : ""}`);
    if (places.length === 0) return [];
    const [went, was] = opened ? ["went", "closed again"] : ["tried to go", "stopped"];
    return `A page ${went} to ${sites!.another}, and was ${was}: ${[...new Set(places)].join("; ")}. ${sites!.list}`;
  });
}

/** The error for a stop; `detail` replaces the stop's own, as the browser's error line does. */
function errorFor(url: string, stop: Exclude<Stop, SiteStop>, detail = stop.detail): Error {
  if (stop.kind === "unresolved") return unresolved(url, stop.host, detail);
  if (stop.kind === "unanswered") return unanswered(url, stop.host, stop.reason, detail);
  if (stop.kind === "pushedOut") return pushedOut(url, stop.target, detail);
  return stop.kind === "refused" ? refusal(url, stop.entry, detail) : proxyFailure(url, stop.entry, detail);
}

async function leave(page: Pick<Page, "goto">): Promise<void> {
  await page.goto("about:blank").catch(() => {});
}

/** The guard's record of refusing `target` since the landing began. */
function refusedSince(landing: Landing, target: string | undefined): BlockedRequest | undefined {
  return target === undefined ? undefined : guardRecordSince(landing.scope.blocked, landing.from, target);
}

/** The guard's record of the upstream proxy failing `target` since the landing began. */
function failedSince(landing: Landing, target: string | undefined): FailedRequest | undefined {
  return target === undefined ? undefined : guardRecordSince(landing.scope.failed, landing.fromFailed, target);
}

/**
 * A refusal the guard answered for with its header, when a flood of other
 * refusals since the landing began may have pushed its record out of the
 * ones a navigation can find. The header is the guard's own (the proxy
 * drops a site's copy on plain http) and holds the class. With no record
 * let go of, the header alone is not taken as a refusal.
 */
function refusedByHeader(landing: Landing, target: string | undefined, cls: string): BlockedRequest | undefined {
  if (target === undefined || !guardRecordsDroppedSince(landing.scope.blocked, landing.from)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(CLASS_TEXT, cls)) return undefined;
  return { target: clipTarget(target), cls: cls as BlockedRequest["cls"] };
}

/**
 * The same for a request the upstream proxy could not carry. The header
 * does not say why, so the proxy is the one the last failure went through,
 * and the reason is not guessed.
 */
function failedByHeader(landing: Landing, target: string | undefined): FailedRequest | undefined {
  if (target === undefined || !guardRecordsDroppedSince(landing.scope.failed, landing.fromFailed)) return undefined;
  const latest = guardRecordLatest(landing.scope.failed);
  return latest ? { target: clipTarget(target), via: latest.via, from: latest.from, reason: "did not carry it" } : undefined;
}

function route(landing: Landing, to: string, redirected: boolean): Route {
  if (targetOf(to) === targetOf(landing.url)) return "self";
  return redirected ? "redirect" : "sent";
}

/** What the proxy could not reach, for the detail line, when it was not the URL itself. */
function reaching(r: Route, entry: FailedRequest): string {
  return r === "self" ? "" : `${ROUTE_TO[r]}${placeOf(entry.target)}.`;
}

/**
 * The guard's own answer in place of a plain http top-level document: its
 * 403 when it refused it, or its 502 when the upstream proxy could not carry
 * it, and only when the guard has a record of that; or its 502 when the name
 * did not resolve or the site did not answer.
 */
function answered(landing: Landing, res: Pick<Response, "url" | "headers">, redirected: boolean): Stop | undefined {
  // The guard writes its own answer only for plain http, and drops a site's
  // own copy of its headers there. Over https the guard only opens a tunnel,
  // and the site writes every header the browser sees, these included: a
  // page that sent them would otherwise be reported as refused or failed.
  let u: URL;
  try {
    u = new URL(res.url());
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:") return undefined;
  const headers = typeof res.headers === "function" ? res.headers() : {};
  const key = targetOf(res.url());
  const r = route(landing, res.url(), redirected);
  const blockedHeader = headers["x-pixelcheck-blocked"];
  if (blockedHeader !== undefined) {
    const entry = refusedSince(landing, key) ?? refusedByHeader(landing, key, blockedHeader);
    if (entry) return { kind: "refused", entry, detail: `${ROUTE[r]}the guard answered 403 in its place.` };
  }
  if (headers["x-pixelcheck-failed"] !== undefined) {
    const entry = failedSince(landing, key) ?? failedByHeader(landing, key);
    if (entry) return { kind: "failed", entry, detail: reaching(r, entry) };
  }
  const noAnswer = headers[NO_ANSWER_HEADER];
  if (headers[UNRESOLVED_HEADER] !== undefined || noAnswer !== undefined) {
    const detail = r === "self" ? "" : `${ROUTE_TO[r]}${u.host}.`;
    if (headers[UNRESOLVED_HEADER] !== undefined) return { kind: "unresolved", host: u.hostname, detail };
    return { kind: "unanswered", host: u.host, reason: noAnswer!, detail };
  }
  return undefined;
}

/** The guard's record of refusing, or of failing to carry, the tunnel a top-level https request opens. */
function tunnelStop(landing: Landing, url: string, r: Route, text: string): Stop | undefined {
  const key = tunnelOf(url);
  if (key === undefined) return undefined;
  const refused = refusedSince(landing, key);
  if (refused) return { kind: "refused", entry: refused, detail: `${ROUTE[r]}the browser reported ${text}.` };
  const failed = failedSince(landing, key);
  if (failed) return { kind: "failed", entry: failed, detail: `${reaching(r, failed)} The browser reported ${text}.`.trim() };
  return undefined;
}

/**
 * A tunnel the browser could not open, with no record of it, while a flood
 * of other refusals since the landing began may have pushed that record
 * out. The guard refused it or the proxy could not carry it, and which is
 * not known. Like the header on plain http (refusedByHeader), this errs on
 * the side of a refusal. With no record let go of, the browser's error
 * alone is not taken as one: a site's own failure reads the same.
 */
function pushedOutStop(landing: Landing, url: string, r: Route, text: string): Stop | undefined {
  const key = tunnelOf(url);
  if (key === undefined) return undefined;
  const dropped =
    guardRecordsDroppedSince(landing.scope.blocked, landing.from) || guardRecordsDroppedSince(landing.scope.failed, landing.fromFailed);
  return dropped ? { kind: "pushedOut", target: key, detail: `${ROUTE[r]}the browser reported ${text}.` } : undefined;
}

function isTopLevel(page: Pick<Page, "mainFrame">, req: Request): boolean {
  try {
    return req.isNavigationRequest() && req.frame() === page.mainFrame();
  } catch {
    return false;
  }
}

/** `url` is what the tab shows now. Leave it when that is not one of the sites its scope is held to. */
function leaveOtherSite(page: WatchedPage, url: string): void {
  const landing = landings.get(page);
  const sites = landing?.scope.sites;
  // A tab in which nothing has opened, such as one that was closed at once, has no address.
  if (!landing || !sites || !url) return;
  if (sites.allows(url)) {
    if (/^https?:/.test(url)) landing.newTab = false;
    return;
  }
  const newTab = landing.newTab === true;
  sites.refuse({ url, newTab, opened: true });
  landing.stop = { kind: "site", url, left: newTab ? page.close().catch(() => {}) : leave(page) };
}

/** Follow the page's top-level navigations into its current landing; once per page. */
function watch(page: WatchedPage, scope: NetGuardScope): void {
  if (watched.has(page)) return;
  watched.add(page);
  page.on("request", (req) => {
    let landing = landings.get(page);
    if (!landing || !isTopLevel(page, req)) return;
    const url = req.url();
    // Where a person went is not kept, and an address they left again does not fail the next call.
    if (landing.scope.withPerson && !req.redirectedFrom()) landings.set(page, (landing = newLanding(landing.scope, url)));
    if (landing.hops.length < MAX_HOPS) landing.hops.push(url);
    if (landing.scope.sites?.allows(url) === false) landing.stop ??= { kind: "site", url };
  });
  if (scope.sites) {
    page.on("framenavigated", (frame) => {
      if (frame === page.mainFrame()) leaveOtherSite(page, frame.url());
    });
  }
  page.on("response", (res) => {
    const landing = landings.get(page);
    if (!landing || landing.stop || !isTopLevel(page, res.request())) return;
    landing.stop = answered(landing, res, res.request().redirectedFrom() !== null);
  });
  page.on("requestfailed", (req) => {
    const landing = landings.get(page);
    if (!landing || landing.stop || !isTopLevel(page, req)) return;
    const text = req.failure()?.errorText ?? "";
    if (!mayBeTunnel(page, text)) return;
    const r = route(landing, req.url(), req.redirectedFrom() !== null);
    landing.stop = tunnelStop(landing, req.url(), r, text) ?? pushedOutStop(landing, req.url(), r, text);
  });
}

/**
 * For a failed https navigation whose failure event has not arrived: the
 * first of its own hops the guard refused, or else one the proxy could not
 * carry; with no record of either, its last hop when a record may have been
 * pushed out (pushedOutStop), since the hops before it led on to it.
 */
function hopStop(landing: Landing, text: string): Stop | undefined {
  const stops = landing.hops.map((hop) => tunnelStop(landing, hop, "self", text)).filter((s) => s !== undefined);
  const last = landing.hops[landing.hops.length - 1];
  return stops.find((s) => s.kind === "refused") ?? stops[0] ?? (last === undefined ? undefined : pushedOutStop(landing, last, "self", text));
}

function newLanding(scope: NetGuardScope, url: string): Landing {
  return { scope, url, from: guardRecordMark(scope.blocked), fromFailed: guardRecordMark(scope.failed), hops: [] };
}

/**
 * Follow the top-level navigations of a page `gotoChecked` did not open, in
 * a browser that stays open between calls: a tab the site opened, or the
 * page an earlier call left behind. A page that is followed already keeps
 * what it recorded, so a refusal between two calls is thrown in the next.
 * The answer to a new tab's first request arrives before the tab is known,
 * so its address is looked up in what the guard has refused. `newTab` says
 * that the site opened it.
 */
export function followPage(page: WatchedPage & Pick<Page, "url">, newTab = false): void {
  const scope = currentNetGuard();
  if (!scope || landings.has(page)) return;
  watch(page, scope);
  const url = page.url();
  const landing = newLanding(scope, url);
  const target = targetOf(url);
  const entry = target === undefined ? undefined : guardRecordSince(scope.blocked, { index: 0, seq: 0 }, target);
  if (entry) landing.stop = { kind: "refused", entry, detail: "the guard answered 403 in its place." };
  landing.newTab = newTab;
  landings.set(page, landing);
  leaveOtherSite(page, url);
}

/** Playwright's error for a navigation that Chromium's error page for an earlier address replaced. */
const ERROR_PAGE_IN_THE_WAY = /is interrupted by another navigation to "chrome-error:/;

/** A failure the browser shows an error page for, as Chromium and Firefox name it; an aborted navigation (a download, a 204) has none. */
const SHOWS_ERROR_PAGE = /net::ERR_(?!ABORTED\b)|\b(NS|SSL|SEC|MOZILLA_PKIX)_ERROR_/;

/** Playwright's error for a port that Firefox does not open: it shows its error page at the address asked for, at once. */
const INTERRUPTED_BY_ITSELF = /: Navigation to "(.+)" is interrupted by another navigation to "\1"$/;

/** How long the browser gets to show its error page, or to finish the navigation that page interrupted. */
const ERROR_PAGE_WAIT_MS = 2_000;

/** Waits until the page's main frame goes somewhere: after a failed `goto`, to the error page. At most `ms`. */
async function errorPageShown(page: OpenablePage, ms: number): Promise<void> {
  if (!page.on) return;
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      page.off?.("framenavigated", onNavigated);
      resolve();
    };
    const onNavigated = (frame: Frame): void => {
      if (frame === page.mainFrame?.()) done();
    };
    const timer = setTimeout(done, ms);
    page.on?.("framenavigated", onNavigated);
  });
}

/**
 * `page.goto` that is not disturbed by Chromium's error page, leaves none on
 * its way for the next one, and ends when the connection is lost mid-page
 * or the page went elsewhere and stays (`isStopped`, `onStay`: see
 * {@link gotoUnlessDropped}).
 *
 * `goto` fails before the browser shows its error page, and a navigation
 * started in between is reported as interrupted by it. So a failure is
 * thrown only once that page is there. When the error page of a navigation
 * started elsewhere still gets in the way, and `mayRetry` holds, the
 * address is opened once more, in the time that is left. The browser goes
 * on with the interrupted navigation, which would interrupt the second try
 * in turn, so that one is waited for first.
 */
async function gotoPastErrorPage(
  page: OpenablePage,
  url: string,
  options: Parameters<Page["goto"]>[1],
  mayRetry: () => boolean = () => true,
  isStopped?: (url: string) => boolean,
  onStay?: OnStay,
): Promise<Response | null> {
  const started = Date.now();
  // A timeout of 0 means none.
  const limited = (options?.timeout ?? 0) > 0;
  const left = (): number => (limited ? Math.max(1, options!.timeout! - (Date.now() - started)) : ERROR_PAGE_WAIT_MS);
  try {
    try {
      return await gotoUnlessDropped(page, url, options, isStopped, onStay);
    } catch (err) {
      if (!ERROR_PAGE_IN_THE_WAY.test(messageOf(err)) || !mayRetry()) throw err;
      await page
        .waitForURL?.((u) => u.protocol !== "chrome-error:", {
          waitUntil: "commit",
          timeout: Math.min(left(), ERROR_PAGE_WAIT_MS),
        })
        .catch(() => undefined);
      return await gotoUnlessDropped(page, url, limited ? { ...options, timeout: left() } : options, isStopped, onStay);
    }
  } catch (err) {
    const message = messageOf(err);
    if (SHOWS_ERROR_PAGE.test(message) && !(err instanceof DroppedPageError)) await errorPageShown(page, ERROR_PAGE_WAIT_MS);
    if (INTERRUPTED_BY_ITSELF.test(message) && /\be=deniedPortAccess\b/.test((await errorPageOf(page)) ?? "")) {
      throw new Error(`page.goto: NS_ERROR_PORT_ACCESS_NOT_ALLOWED at ${url}`, { cause: err });
    }
    throw err;
  }
}

/** The first line of an error's message, which is Playwright's own; the call log follows it. */
function messageOf(err: unknown): string {
  return firstLine(err instanceof Error ? err.message : String(err));
}

/**
 * `page.goto`, failing with {@link GuardRefusedPageError} when the guard
 * refused the document. A caller that shows the page as it is, also when it
 * went on to a download before it had loaded, passes `onStay`.
 */
export async function gotoChecked(
  page: WatchedPage,
  url: string,
  options?: Parameters<Page["goto"]>[1],
  onStay?: OnStay,
): Promise<Response | null> {
  const scope = currentNetGuard();
  if (!scope) return gotoPastErrorPage(page, url, options, undefined, undefined, onStay);
  watch(page, scope);
  const landing = newLanding(scope, url);
  landings.set(page, landing);
  let response: Response | null;
  try {
    response = await gotoPastErrorPage(
      page,
      url,
      options,
      () => landing.stop === undefined,
      (to) => scope.sites?.allows(to) === false,
      onStay,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const tunnel = mayBeTunnel(page, message);
    // A refused top-level request explains the failure, whatever the browser
    // called it (a timeout, an interrupted navigation). For a refused tunnel,
    // only a hop of this navigation counts, never another request's refusal.
    const stop = landing.stop ?? (tunnel ? hopStop(landing, firstLine(message)) : undefined);
    if (!stop) throw withCause(cutOff(scope, landing.hops.at(-1) ?? url) ?? err, page as Page, url);
    if (stop.kind === "site") {
      await stay(page, scope, stop);
      throw refusedSite(scope.sites!, url, stop, true);
    }
    landings.delete(page);
    await leave(page);
    throw tunnel ? errorFor(url, stop, firstLine(message)) : errorFor(url, stop);
  }
  // The navigation's final response; a URL other than the one asked for was a redirect.
  if (!landing.stop && response) landing.stop = answered(landing, response, true);
  await throwIfGuardRefused(page);
  const cut = response && cutOff(scope, response.url());
  if (cut) throw withCause(cut, page as Page, url);
  return response;
}

/**
 * The error for a page whose site stopped answering in the middle of it, as
 * the guard's proxy saw it. It keeps that for WebKit alone, which on Linux
 * has the same words for a connection closed without a page, and on Windows
 * shows the half that arrived as the page.
 */
function cutOff(scope: NetGuardScope, url: string): Error | undefined {
  if (!scope.proxies.some((proxy) => proxy.wasCut(url))) return undefined;
  return new DroppedPageError(`page.goto: The connection was lost in the middle of the page at ${url}`);
}

/**
 * Throw when the guard refused, or the upstream proxy could not carry, a
 * top-level navigation of `page` since its last `gotoChecked`: a redirect,
 * or the page sending the browser somewhere while it settled. Leaves the
 * page first. Callers run it once the page has settled, before they read it.
 */
export async function throwIfGuardRefused(page: Pick<Page, "goto"> & Partial<Pick<Page, "url">>): Promise<void> {
  const landing = landings.get(page);
  if (!landing?.stop) return;
  const { scope, stop } = landing;
  if (stop.kind === "site") {
    await stay(page, scope, stop);
    throw refusedSite(scope.sites!, landing.url, stop, false);
  }
  landings.delete(page);
  await leave(page);
  throw errorFor(landing.url, stop);
}

/** The tab keeps what it has now, which is nothing once it has left a page, and is followed on from there. */
async function stay(page: object & Partial<Pick<Page, "url">>, scope: NetGuardScope, stop: SiteStop): Promise<void> {
  await stop.left;
  landings.set(page, newLanding(scope, page.url?.() ?? "about:blank"));
}

/**
 * Do not fail the next call for a site the page tried to go to since the
 * last one: the page is still there to be read, or the tab is empty. The
 * session tells it as a notice.
 */
export async function passOverRefusedSite(page: object & Partial<Pick<Page, "url">>): Promise<void> {
  const landing = landings.get(page);
  if (landing?.stop?.kind === "site") await stay(page, landing.scope, landing.stop);
}
