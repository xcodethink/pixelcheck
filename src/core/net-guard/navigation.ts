/**
 * Open a page's document, and fail when the network guard refused it.
 *
 * A URL a tool is given passes the URL check, but the document can still
 * lead somewhere the guard refuses: a redirect to the cloud metadata
 * endpoint, to another port on this machine, or to a private address. The
 * guard refuses that request, and the browser shows what it got instead:
 * for plain http, the guard's own 403 page; for https, an error. Before
 * this check, the 403 page passed for the site's content: the call said
 * `status: ok`, and the guard's own refusal came back as the page's text.
 *
 * `gotoChecked` navigates like `page.goto`. Inside a guard scope, when the
 * guard refused the document during this navigation, it leaves the page
 * (about:blank) and throws a {@link GuardRefusedPageError} that says which
 * address was refused. Outside a guard scope it is `page.goto`.
 *
 * Only the guard's own records count. A site that sends the guard's
 * header itself changes nothing, because the guard has no record of
 * refusing it.
 */
import type { Page, Response } from "playwright";

import { CLASS_TEXT, type BlockedRequest } from "./proxy.js";
import { currentNetGuard } from "./scope.js";

/** How a refused tunnel shows up in `page.goto`'s error: the guard answered 403, or closed it. */
const REFUSED_TUNNEL = /net::ERR_(TUNNEL_CONNECTION_FAILED|EMPTY_RESPONSE|CONNECTION_CLOSED|CONNECTION_RESET|SSL_PROTOCOL_ERROR)\b/;

const MAX_PLACE_CHARS = 60;
const MAX_URL_CHARS = 80;

export class GuardRefusedPageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GuardRefusedPageError";
  }
}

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

/** `page.goto`, failing with {@link GuardRefusedPageError} when the guard refused the document. */
export async function gotoChecked(
  page: Pick<Page, "goto">,
  url: string,
  options?: Parameters<Page["goto"]>[1],
): Promise<Response | null> {
  const scope = currentNetGuard();
  if (!scope) return page.goto(url, options);
  const from = scope.blocked.length;
  let response: Response | null;
  try {
    response = await page.goto(url, options);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const added = scope.blocked.slice(from);
    // A refused tunnel is recorded as host:port; nothing else of the new page loads before it.
    const entry = REFUSED_TUNNEL.test(message) ? (added.find((b) => !b.target.includes("://")) ?? added[0]) : undefined;
    if (!entry) throw err;
    await leave(page);
    throw refusal(url, entry, firstLine(message));
  }
  const landed = response?.url();
  const headers = typeof response?.headers === "function" ? response.headers() : {};
  if (landed !== undefined && headers["x-pixelcheck-blocked"] !== undefined) {
    const key = targetOf(landed);
    const entry = scope.blocked.slice(from).find((b) => b.target === key);
    if (entry) {
      await leave(page);
      const how = targetOf(url) === key ? "the guard answered 403 in its place" : "the page redirected there, and the guard answered 403 in its place";
      throw refusal(url, entry, `${how}.`);
    }
  }
  return response;
}
