/**
 * What to do about a request the upstream proxy could not carry: the
 * sentence that follows the failure in an error (navigation.ts) and in a
 * reply's notice (scope.ts).
 */
import {
  FETCHED_BY_NAME_FIX,
  fetchedByName,
  REFUSED_BY_NAME_FIX,
  refusedByName,
  refusedTunnel,
  UNREADABLE_UPSTREAM,
  UNREADABLE_UPSTREAM_FIX,
  UNRESOLVED_HERE,
  UNRESOLVED_HERE_FIX,
  UPSTREAM_RESOLVES_HINT,
  type FailedRequest,
} from "./proxy.js";
import {
  NOT_SOCKS5,
  SOCKS5_LOGIN_REFUSED,
  SOCKS5_LOGIN_TOO_LONG,
  SOCKS5_OTHER_LOGIN,
  SOCKS5_WANTS_LOGIN,
  socks5SiteFailed,
} from "./socks5.js";
import {
  SYSTEM_PROXY_AUTOMATIC,
  SYSTEM_PROXY_ELSEWHERE,
  SYSTEM_PROXY_FIX,
  SYSTEM_PROXY_OTHER_KIND,
  SYSTEM_PROXY_UNREAD,
} from "./system-proxy.js";

const NOT_FOLLOWED: ReadonlySet<string> = new Set([
  SYSTEM_PROXY_AUTOMATIC,
  SYSTEM_PROXY_ELSEWHERE,
  SYSTEM_PROXY_OTHER_KIND,
  SYSTEM_PROXY_UNREAD,
]);

const LOGIN_FORM =
  "A login goes into the proxy's address, as socks5://user:password@host:port, with characters such as @, : and / percent-encoded.";
const SYSTEM_LOGIN =
  "PixelCheck does not read a login saved in the system's settings: for a proxy that asks for one, set HTTPS_PROXY and HTTP_PROXY, with the login in the address, in the PixelCheck MCP server's environment and restart the server.";

function wantsLogin(reason: string): boolean {
  return reason === SOCKS5_WANTS_LOGIN || /^answered 407\b/.test(reason);
}

/** What to do, when the failure says more than that the proxy could not be used; otherwise undefined. */
export function upstreamFix({ reason, from }: Pick<FailedRequest, "reason" | "from">): string | undefined {
  if (NOT_FOLLOWED.has(reason)) return SYSTEM_PROXY_FIX;
  if (from === "system" && wantsLogin(reason)) return SYSTEM_LOGIN;
  if (reason === UNREADABLE_UPSTREAM) return UNREADABLE_UPSTREAM_FIX;
  if (reason === UNRESOLVED_HERE) return UNRESOLVED_HERE_FIX;
  if (fetchedByName(reason)) return FETCHED_BY_NAME_FIX;
  if (refusedByName(reason)) return REFUSED_BY_NAME_FIX;
  if (refusedTunnel(reason)) {
    return `The network guard opens a tunnel to the address it checked, and this proxy may allow tunnels only to names or to port 443. ${UPSTREAM_RESOLVES_HINT}`;
  }
  if (socks5SiteFailed(reason)) return "The proxy works; it is the site that it could not reach. Check that the site is up and that the proxy may reach it.";
  if (reason === NOT_SOCKS5) return "Check the address: something else listens there. An HTTP proxy is written http://host:port.";
  if ([SOCKS5_WANTS_LOGIN, SOCKS5_LOGIN_REFUSED, SOCKS5_LOGIN_TOO_LONG].includes(reason)) return LOGIN_FORM;
  if (reason === SOCKS5_OTHER_LOGIN) return "PixelCheck can sign in to a SOCKS5 proxy only with a user name and password.";
  return undefined;
}

/** Where the proxy was set, for a sentence: `the persona's proxy`, `macOS network settings`, or the proxy variables. */
export function whereSet(entry: Pick<FailedRequest, "from" | "setIn">, variables: string): string {
  if (entry.from === "persona") return "the persona's proxy";
  return entry.from === "system" ? `set in ${entry.setIn ?? "the system's network settings"}` : variables;
}
