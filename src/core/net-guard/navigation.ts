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
 * callers run before they read the page. Outside a guard scope
 * `gotoChecked` is `page.goto`.
 *
 * Only the guard's own records count, matched to the page's own top-level
 * navigation: a site that sends the guard's header itself changes nothing,
 * because the guard has no record of refusing it, and a refusal of
 * something else the page asked for (a fetch, an image) is not blamed for a
 * navigation that failed for its own reasons.
 */
import type { Page, Request, Response } from "playwright";

import { CLASS_TEXT, type BlockedRequest } from "./proxy.js";
import { currentNetGuard, type NetGuardScope } from "./scope.js";

/** How a refused tunnel shows up in the browser: the guard answered 403, or closed it. */
const REFUSED_TUNNEL = /net::ERR_(TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE|CONNECTION_CLOSED|CONNECTION_RESET|SSL_PROTOCOL_ERROR)\b/;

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

/** The page methods the watch uses; a Playwright `Page` has them all. */
type WatchedPage = Pick<Page, "goto" | "on" | "mainFrame">;

interface Refusal {
  entry: BlockedRequest;
  detail: string;
}

/** The page's navigation since the last `gotoChecked`. */
interface Landing {
  scope: NetGuardScope;
  /** The URL the caller asked to open. */
  url: string;
  /** How many refusals the scope held when it began: older ones are not this navigation's. */
  from: number;
  /** Top-level requests since it began: the URL, each redirect, and any navigation the page made. */
  hops: string[];
  refusal?: Refusal;
}

/** How the page got to a refused place, as the start of the error's detail line. */
const ROUTE = {
  self: "",
  redirect: "the page redirected there, and ",
  sent: "the page sent the browser there, and ",
} as const;

const landings = new WeakMap<object, Landing>();
const watched = new WeakSet<object>();

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Where the refused request went: the origin of a URL, or `host:port` for a
 * tunnel. The path is left out: the page chose it, and it is not needed to
 * say what was refused.
 */
function placeOf(target: string): string {
  if (!target.includes("://")) return clip(target, MAX_PLACE_CHARS);
  try {
    const u = new URL(target);
    return clip(`${u.protocol}//${u.host}`, MAX_PLACE_CHARS);
  } catch {
    return clip(target, MAX_PLACE_CHARS);
  }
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

async function leave(page: Pick<Page, "goto">): Promise<void> {
  await page.goto("about:blank").catch(() => {});
}

function since(landing: Landing): BlockedRequest[] {
  return landing.scope.blocked.slice(landing.from);
}

function route(landing: Landing, to: string, redirected: boolean): keyof typeof ROUTE {
  if (targetOf(to) === targetOf(landing.url)) return "self";
  return redirected ? "redirect" : "sent";
}

/** The guard's 403 in place of a top-level document, when the guard has a record of refusing it. */
function answered(landing: Landing, res: Pick<Response, "url" | "headers">, redirected: boolean): Refusal | undefined {
  const headers = typeof res.headers === "function" ? res.headers() : {};
  if (headers["x-pixelcheck-blocked"] === undefined) return undefined;
  const key = targetOf(res.url());
  const entry = since(landing).find((b) => b.target === key);
  if (!entry) return undefined;
  return { entry, detail: `${ROUTE[route(landing, res.url(), redirected)]}the guard answered 403 in its place.` };
}

/** The guard's record of refusing the tunnel a top-level https request opens. */
function tunnelRefused(landing: Landing, url: string): BlockedRequest | undefined {
  const key = tunnelOf(url);
  return key === undefined ? undefined : since(landing).find((b) => b.target === key);
}

function isTopLevel(page: WatchedPage, req: Request): boolean {
  try {
    return req.isNavigationRequest() && req.frame() === page.mainFrame();
  } catch {
    return false;
  }
}

/** Follow the page's top-level navigations into its current landing; once per page. */
function watch(page: WatchedPage): void {
  if (watched.has(page)) return;
  watched.add(page);
  page.on("request", (req) => {
    const landing = landings.get(page);
    if (landing && landing.hops.length < MAX_HOPS && isTopLevel(page, req)) landing.hops.push(req.url());
  });
  page.on("response", (res) => {
    const landing = landings.get(page);
    if (!landing || landing.refusal || !isTopLevel(page, res.request())) return;
    landing.refusal = answered(landing, res, res.request().redirectedFrom() !== null);
  });
  page.on("requestfailed", (req) => {
    const landing = landings.get(page);
    if (!landing || landing.refusal || !isTopLevel(page, req)) return;
    const text = req.failure()?.errorText ?? "";
    const entry = REFUSED_TUNNEL.test(text) ? tunnelRefused(landing, req.url()) : undefined;
    if (!entry) return;
    const lead = ROUTE[route(landing, req.url(), req.redirectedFrom() !== null)];
    landing.refusal = { entry, detail: `${lead}the browser reported ${text}.` };
  });
}

/** `page.goto`, failing with {@link GuardRefusedPageError} when the guard refused the document. */
export async function gotoChecked(
  page: WatchedPage,
  url: string,
  options?: Parameters<Page["goto"]>[1],
): Promise<Response | null> {
  const scope = currentNetGuard();
  if (!scope) return page.goto(url, options);
  watch(page);
  const landing: Landing = { scope, url, from: scope.blocked.length, hops: [] };
  landings.set(page, landing);
  let response: Response | null;
  try {
    response = await page.goto(url, options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const tunnel = REFUSED_TUNNEL.test(message);
    // A refused top-level request explains the failure, whatever the browser
    // called it (a timeout, an interrupted navigation). For a refused tunnel,
    // only a hop of this navigation counts, never another request's refusal.
    const entry =
      landing.refusal?.entry ??
      (tunnel ? landing.hops.map((hop) => tunnelRefused(landing, hop)).find((e) => e !== undefined) : undefined);
    if (!entry) throw err;
    landings.delete(page);
    await leave(page);
    throw refusal(url, entry, tunnel ? firstLine(message) : (landing.refusal?.detail ?? firstLine(message)));
  }
  // The navigation's final response; a URL other than the one asked for was a redirect.
  if (!landing.refusal && response) landing.refusal = answered(landing, response, true);
  await throwIfGuardRefused(page);
  return response;
}

/**
 * Throw when the guard refused a top-level navigation of `page` since its
 * last `gotoChecked`: a redirect, or the page sending the browser somewhere
 * the guard refuses while it settled. Leaves the page first. Callers run it
 * once the page has settled, before they read it.
 */
export async function throwIfGuardRefused(page: Pick<Page, "goto">): Promise<void> {
  const landing = landings.get(page);
  if (!landing?.refusal) return;
  landings.delete(page);
  await leave(page);
  throw refusal(landing.url, landing.refusal.entry, landing.refusal.detail);
}
