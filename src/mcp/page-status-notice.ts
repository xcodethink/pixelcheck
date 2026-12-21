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
 * the last document request for the final URL. Nothing is said when the
 * log was cut at its request limit (`truncated_count`): the kept requests
 * are the first ones, so a later answer for the same URL may be the one
 * that was left out, and an earlier one would be stale. A page that changed
 * its address with `history.pushState` has no document request for it and
 * gets no line; the log does not say which frame a document belongs to, so
 * the last document of any URL could be a frame's.
 */
import { STATUS_CODES } from "node:http";

import { redactUrl } from "../core/url-redaction.js";

/** The parts of a page tool's result this reads; every page tool's result has them. */
interface PageReply {
  status?: string;
  url_final?: string;
  diagnostics?: {
    network?: {
      requests?: ReadonlyArray<{ url: string; resource_type?: string; status: number | null }>;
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
  let status: number | null | undefined;
  for (const r of requests) {
    if (r.resource_type === "document" && withoutFragment(r.url) === final) status = r.status;
  }
  return typeof status === "number" && status >= 400 ? status : undefined;
}

/** A line for the end of the reply when the page answered with an HTTP error status; otherwise null. */
export function pageStatusNotice(reply: PageReply): string | null {
  const status = pageErrorStatus(reply);
  if (status === undefined) return null;
  const text = STATUS_CODES[status];
  return (
    `The page answered HTTP ${status}${text ? ` (${text})` : ""}. ` +
    "The reply describes the page the site sent with that status, not a page that loaded normally."
  );
}
