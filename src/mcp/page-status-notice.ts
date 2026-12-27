/**
 * Say when the page a tool read is not the page that was asked for: a
 * CAPTCHA, a check of the browser or a refusal in its place, a blank page
 * (core/block-page.ts tells them), or a page that answered with an HTTP
 * error status, which the rest of this comment is about.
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
 * When the proxy set in the server's environment fetched a plain-http page
 * itself (PIXELCHECK_UPSTREAM_RESOLVES=1), a 502, 503 or 504 may be the
 * proxy's own answer, and the line says so.
 */
import { STATUS_CODES } from "node:http";

import { explainProblem, type PageProblem } from "../core/block-page.js";
import { bypassesUpstream, upstreamFromEnv } from "../core/net-guard/policy.js";
import { classifyHost, isLocalhostName, reachesThisMachine } from "../core/net-guard/host-class.js";
import { redactUrl } from "../core/url-redaction.js";

/** The parts of a page tool's result this reads; every page tool's result has them. */
interface PageReply {
  status?: string;
  url_final?: string;
  page_problem?: PageProblem;
  diagnostics?: {
    network?: {
      requests?: ReadonlyArray<{ url: string; resource_type?: string; status: number | null; mocked?: true }>;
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

/** Whether a rule of the call answered for the final page. */
function isMockedPage({ url_final, diagnostics }: PageReply): boolean {
  const final = withoutFragment(redactUrl(url_final ?? ""));
  return diagnostics?.network?.requests?.some((r) => r.mocked && r.resource_type === "document" && withoutFragment(r.url) === final) === true;
}

/** Statuses that send the browser on to another request; the page is what comes after. */
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Statuses an http proxy sends itself when it could not get an answer from the site. */
const GATEWAY_ERRORS = new Set([502, 503, 504]);

/**
 * The proxy the network guard hands the request for `url` to fetch itself,
 * so that a 502, 503 or 504 can be the proxy's own answer, as a message
 * names it; undefined when there is none. The guard reaches that proxy through a tunnel to
 * the address it checked, for https and plain http alike: the proxy then
 * only carries the bytes, and one that cannot connect fails the tunnel,
 * which fails the call. Only with PIXELCHECK_UPSTREAM_RESOLVES=1 does it send
 * a plain-http request to the proxy by name, to the http:// proxy HTTP_PROXY
 * (then ALL_PROXY) names, except for hosts NO_PROXY names and for this
 * machine, which is reached directly. With PIXELCHECK_USE_SYSTEM_PROXY=1 and
 * no proxy variable it is the one in the network settings, which are not
 * read again here.
 */
function fetchingProxy(url: string, env: NodeJS.ProcessEnv): string | undefined {
  if (env.PIXELCHECK_UPSTREAM_RESOLVES !== "1") return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:") return undefined;
  const host = u.hostname;
  if (isLocalhostName(host)) return undefined;
  const cls = classifyHost(host);
  if (cls !== null && reachesThisMachine(cls)) return undefined;
  const upstream = upstreamFromEnv(env);
  if (bypassesUpstream(upstream.noProxy, host, u.port ? Number(u.port) : 80)) return undefined;
  // A SOCKS5 proxy only carries the bytes, and any other kind is not used.
  if (upstream.http?.protocol === "http:") return "the proxy set by HTTP_PROXY or ALL_PROXY in the PixelCheck MCP server's environment";
  if (env.PIXELCHECK_USE_SYSTEM_PROXY === "1" && !upstream.http && !upstream.https) {
    return "the proxy in this machine's network settings (if they name one for http pages)";
  }
  return undefined;
}

/** Whether a proxy may have fetched the page itself ({@link fetchingProxy}). */
export function proxyFetchedPage(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return fetchingProxy(url, env) !== undefined;
}

/** A line for the end of the reply when the page answered with an HTTP error status; otherwise null. */
export function pageStatusNotice(reply: PageReply, env: NodeJS.ProcessEnv = process.env): string | null {
  const status = pageErrorStatus(reply);
  if (status === undefined) return null;
  const text = STATUS_CODES[status];
  const answer = `The page answered HTTP ${status}${text ? ` (${text})` : ""}`;
  if (isMockedPage(reply)) return `${answer}, as a rule of \`mocks\` says. The reply describes that answer, not the site.`;
  const answered = `${answer}. `;
  // A proxy that cannot reach the site answers with one of these itself, and
  // the page log cannot tell its error page from the site's.
  const proxy = GATEWAY_ERRORS.has(status) && reply.url_final ? fetchingProxy(reply.url_final, env) : undefined;
  if (proxy) {
    return (
      answered +
      `PIXELCHECK_UPSTREAM_RESOLVES=1 had ${proxy} fetch this plain-http page itself, ` +
      `and a proxy answers ${status} itself when it cannot get an answer from the site, ` +
      "so the reply may describe the proxy's error page rather than the site's."
    );
  }
  return answered + "The reply describes the page the site sent with that status, not a page that loaded normally.";
}

/** A line for the end of the reply when the page is not what was asked for; otherwise null. */
export function pageNotice(reply: PageReply): string | null {
  const { page_problem: problem } = reply;
  if (!problem) return pageStatusNotice(reply);
  const ordinary = problem.kind === "blank" || problem.kind === "captcha_in_form" || problem.kind === "not_loaded";
  if (!ordinary && isMockedPage(reply)) return `The page is what a rule of \`mocks\` says, not the site: one that stands in the way (${problem.evidence.join("; ")}).`;
  const said = explainProblem(problem);
  // The other kinds name the status among their evidence.
  const status = ordinary ? pageStatusNotice(reply) : null;
  return status ? `${said} ${status}` : said;
}
