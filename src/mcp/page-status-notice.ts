/**
 * Say when the page a tool read answered with an HTTP error status.
 *
 * A page tool's `status` says whether the call worked, not what the site
 * answered: a URL that answers 404 or 500 still opens, and the reply says
 * `status: "ok"` and describes the site's error page. Nothing in the reply
 * said the page was an error page, so a caller read a "Not Found" page as
 * the page it asked for. The reply now ends with a line that says so. The
 * result itself is unchanged.
 *
 * The status comes from the page's network log in `diagnostics.network`:
 * the document requests for the final URL, leaving out redirect hops. The
 * log does not say which frame a document belongs to, so a frame or a
 * reload at the same URL looks the same as the page. A line is given only
 * when every such answer agrees. Nothing is said when they disagree, when
 * one has no status yet, when one failed (a failed request is kept without
 * its status), or when the log was cut at its request limit
 * (`truncated_count`), since the page's own answer may be among the
 * requests left out. A page that changed its address with
 * `history.pushState` has no document request for it and gets no line.
 *
 * When the request went through a proxy set in the server's environment,
 * a 502, 503 or 504 may be the proxy's own answer, and the line says so.
 */
import { STATUS_CODES } from "node:http";

import { bypassesUpstream, upstreamFromEnv } from "../core/net-guard/policy.js";
import { classifyHost, isLocalhostName, reachesThisMachine } from "../core/url-guard.js";
import { redactUrl } from "../core/url-redaction.js";

/** The parts of a page tool's result this reads; every page tool's result has them. */
interface PageReply {
  status?: string;
  url_final?: string;
  diagnostics?: {
    network?: {
      requests?: ReadonlyArray<{ url: string; resource_type?: string; status: number | null }>;
      failures?: ReadonlyArray<{ url: string; resource_type?: string }>;
      truncated_count?: number;
    };
  };
}

function withoutFragment(url: string): string {
  const hash = url.indexOf("#");
  return hash === -1 ? url : url.slice(0, hash);
}

/**
 * The HTTP status the final page answered with, when it was 400 or above
 * and the call itself worked; otherwise undefined.
 */
export function pageErrorStatus(reply: PageReply): number | undefined {
  if (reply.status !== "ok" || !reply.url_final) return undefined;
  const network = reply.diagnostics?.network;
  const requests = network?.requests;
  if (!requests || (network?.truncated_count ?? 0) > 0) return undefined;
  // The network log stores URLs redacted; compare like with like.
  const final = withoutFragment(redactUrl(reply.url_final));
  const atFinal = (r: { url: string; resource_type?: string }) =>
    r.resource_type === "document" && withoutFragment(r.url) === final;
  if (network?.failures?.some(atFinal)) return undefined;
  const answers = requests
    .filter(atFinal)
    .map((r) => r.status)
    .filter((s) => s === null || !REDIRECTS.has(s));
  const [status] = answers;
  if (typeof status !== "number" || answers.some((s) => s !== status)) return undefined;
  return status >= 400 ? status : undefined;
}

/** Statuses that send the browser on to another request; the page is what comes after. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Statuses an http proxy sends itself when it could not get an answer from the site. */
const GATEWAY_ERRORS = new Set([502, 503, 504]);

/**
 * Whether the network guard sends a request for `url` through the proxy
 * set in the server's environment, as it chooses one: HTTPS_PROXY (then
 * HTTP_PROXY) for https, HTTP_PROXY for http, ALL_PROXY for both, except
 * for hosts NO_PROXY names and for this machine, which is reached directly.
 */
export function goesThroughUpstreamProxy(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname;
  if (isLocalhostName(host)) return false;
  const cls = classifyHost(host);
  if (cls !== null && reachesThisMachine(cls)) return false;
  const upstream = upstreamFromEnv(env);
  const proxy = u.protocol === "https:" ? (upstream.https ?? upstream.http) : upstream.http;
  if (!proxy) return false;
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  return !bypassesUpstream(upstream.noProxy, host, port);
}

/** A line for the end of the reply when the page answered with an HTTP error status; otherwise null. */
export function pageStatusNotice(reply: PageReply, env: NodeJS.ProcessEnv = process.env): string | null {
  const status = pageErrorStatus(reply);
  if (status === undefined) return null;
  const text = STATUS_CODES[status];
  const answered = `The page answered HTTP ${status}${text ? ` (${text})` : ""}. `;
  // A proxy that cannot reach the site answers with one of these itself, and
  // the page log cannot tell its error page from the site's.
  if (GATEWAY_ERRORS.has(status) && reply.url_final && goesThroughUpstreamProxy(reply.url_final, env)) {
    return (
      answered +
      "The request went through the proxy set by HTTPS_PROXY, HTTP_PROXY or ALL_PROXY in the PixelCheck MCP server's environment, " +
      `and a proxy answers ${status} itself when it cannot get an answer from the site, ` +
      "so the reply may describe the proxy's error page rather than the site's."
    );
  }
  return answered + "The reply describes the page the site sent with that status, not a page that loaded normally.";
}
