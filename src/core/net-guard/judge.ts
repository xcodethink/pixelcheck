/**
 * Whether a page may reach `host:port`, decided on the addresses the name
 * resolves to rather than on how it is spelled. A public-looking name that
 * resolves to a private address (`10.0.0.5.nip.io`, a DNS rebinding
 * domain) is judged by that address.
 *
 * The guard proxy connects to the address judged here, never resolving
 * the name a second time, so the answer cannot change between the check
 * and the connection.
 */
import { promises as dns } from "node:dns";

import { classifyHost, reachesThisMachine, type HostClass } from "../url-guard.js";
import { hostAllowed, type NetGuardPolicy } from "./policy.js";

export type Resolver = (host: string) => Promise<string[]>;

const systemResolver: Resolver = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

let resolverOverride: Resolver | null = null;

/** Tests map names to addresses without touching DNS. Production code never sets this. */
export function _setResolverForTests(fn: Resolver | null): void {
  resolverOverride = fn;
}

export function resolveHost(host: string): Promise<string[]> {
  return (resolverOverride ?? systemResolver)(host);
}

export type Verdict =
  /**
   * `address` is the IP to connect to (`localhost` for this machine's
   * names); absent when the name did not resolve here.
   */
  | { allow: true; address?: string }
  /** `address` is what the name led to; `localhost` for a `*.localhost` name. */
  | { allow: false; cls: HostClass; address?: string };

/** An address as `URL.hostname` spells it: IPv6 in brackets. */
export function hostOf(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

function ipLiteral(host: string): string | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  if (host.startsWith("[") && host.endsWith("]")) return host.slice(1, -1);
  return null;
}

/**
 * Judge `host` (lower case, as `URL.hostname` gives it) on `port`.
 * Metadata is refused under every setting. This machine's addresses
 * (loopback, 0.0.0.0/8, `[::]`) are never allowed here, by any setting:
 * the proxy's chain rules decide what reaches this machine. `allowPrivate`
 * does not open it, or any page could reach every local port by pointing
 * a name of its own at 127.0.0.1 (DNS rebinding), and a rule naming one of
 * its addresses does not let in other names that resolve to it, for the
 * same reason. A link-local address is allowed
 * only by a rule naming the address itself: clouds run internal services
 * across 169.254.0.0/16, so neither `allowPrivate` nor a rule naming a host
 * that resolves there opens one. Any other non-public class is allowed by
 * `allowPrivate` or by a rule naming the host or the address.
 */
export async function judgeHost(policy: NetGuardPolicy, host: string, port: number): Promise<Verdict> {
  const name = host.toLowerCase().replace(/\.+$/, "");
  /** Whether a `cls` address is allowed, reached by `name` (and, for a resolved name, at `address`). */
  const allowed = (cls: HostClass, address?: string): boolean => {
    if (cls === "metadata") return false;
    if (reachesThisMachine(cls)) return false;
    const byAddress = address !== undefined && hostAllowed(policy.allowHosts, hostOf(address), port);
    if (cls === "link-local") return address === undefined ? hostAllowed(policy.allowHosts, name, port) : byAddress;
    return policy.allowPrivate || byAddress || hostAllowed(policy.allowHosts, name, port);
  };

  const spelled = classifyHost(name);
  if (spelled === "metadata") return { allow: false, cls: "metadata" };
  const literal = ipLiteral(name);
  if (literal !== null) {
    if (spelled === null || allowed(spelled)) return { allow: true, address: literal };
    return { allow: false, cls: spelled, address: literal };
  }
  // `localhost` and `*.localhost` lead to this machine without asking DNS.
  if (spelled !== null && !allowed(spelled)) return { allow: false, cls: spelled, ...(spelled === "loopback" ? { address: "localhost" } : {}) };
  // `localhost` and `*.localhost` are this machine without asking DNS, as
  // browsers treat them; connecting by the name lets Node pick IPv4 or IPv6.
  if (spelled === "loopback") return { allow: true, address: "localhost" };

  let addresses: string[];
  try {
    addresses = await resolveHost(name);
  } catch {
    return { allow: true };
  }
  if (addresses.length === 0) return { allow: true };
  for (const address of addresses) {
    if (classifyHost(hostOf(address)) === "metadata") return { allow: false, cls: "metadata", address };
  }
  let refused: { cls: HostClass; address: string } | undefined;
  for (const address of addresses) {
    const cls = classifyHost(hostOf(address));
    if (cls === null || allowed(cls, address)) return { allow: true, address };
    refused ??= { cls, address };
  }
  return { allow: false, ...refused! };
}
