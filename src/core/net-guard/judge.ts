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
import { HostLookups } from "./lookups.js";
import { hostAllowed, isWritten, type NetGuardPolicy } from "./policy.js";
import { isOwnAddress } from "./own-addresses.js";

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
   * names); absent when the name did not resolve here. `more` are the
   * name's other addresses that are allowed too, to try when nothing
   * answers there: a server may listen on only one of them.
   */
  | { allow: true; address?: string; more?: string[] }
  /**
   * `address` is what the name led to; `localhost` for a `*.localhost` name.
   * `rebound`: the name led to a public address earlier in the call, and
   * only an entry naming `address` itself would open it.
   */
  | { allow: false; cls: HostClass; address?: string; rebound?: true };

/**
 * The class of an address (as `URL.hostname` spells it), with the
 * addresses of this machine's own network interfaces counted as this
 * machine: a server listening on every interface answers there too.
 */
function classifyAddress(host: string): HostClass | null {
  const cls = classifyHost(host);
  if (cls === "metadata" || (cls !== null && reachesThisMachine(cls))) return cls;
  return isOwnAddress(host) ? "loopback" : cls;
}

/** An address as `URL.hostname` spells it: IPv6 in brackets. */
export function hostOf(address: string): string {
  return address.includes(":") ? `[${address}]` : address;
}

/** Allowed at the first of `addresses`, or at one of the others. */
function openAt(addresses: readonly string[]): Verdict {
  const [address, ...more] = addresses;
  return { allow: true, address: address!, ...(more.length > 0 ? { more } : {}) };
}

function ipLiteral(host: string): string | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return host;
  if (host.startsWith("[") && host.endsWith("]")) return host.slice(1, -1);
  return null;
}

/**
 * Judge `host` (lower case, as `URL.hostname` gives it) on `port`.
 * Metadata is refused under every setting. This machine's addresses
 * (loopback, 0.0.0.0/8, `[::]`, and the addresses of its own network
 * interfaces, judged as loopback) are never allowed here, by any setting:
 * the proxy's chain rules decide what reaches this machine. `allowPrivate`
 * does not open it, or any page could reach every local port by pointing
 * a name of its own at 127.0.0.1 (DNS rebinding), and a rule naming one of
 * its addresses does not let in other names that resolve to it, for the
 * same reason. A link-local address is allowed
 * only by a rule naming the address itself: clouds run internal services
 * across 169.254.0.0/16, so neither `allowPrivate` nor a rule naming a host
 * that resolves there opens one. Any other non-public class is allowed by
 * `allowPrivate` or by a rule naming the host or the address.
 *
 * An address the user wrote for a run (`policy.written`) is allowed on its
 * port, this machine's included, under everything but
 * PIXELCHECK_BLOCK_LOOPBACK=1. A written name is not let in at a link-local
 * address, nor at a private address once it has led to a public one: the
 * site it names may not be the user's own.
 *
 * `publicNames` holds the names that led to a public address earlier in
 * the call; a name is added when it does. Such a name is not let in at an
 * address that only a rule naming the address opens. A site can answer
 * with its own address first, so its page loads, then point its name at a
 * private address a rule names (DNS rebinding), and the page would read
 * that machine as its own origin. `allowPrivate` and a rule naming the
 * host still open it, and so does the rule for a name that has led only
 * to private addresses in the call, such as an internal name whose first
 * answer is that address.
 *
 * `lookups` holds the call's name lookups (lookups.ts): a name that led to
 * a public address is not asked about again for 30 seconds, and one that
 * gives no answer in five seconds counts as not resolved. Without one, the
 * name is looked up for this judgement alone.
 */
export async function judgeHost(
  policy: NetGuardPolicy,
  host: string,
  port: number,
  publicNames?: Set<string>,
  lookups: HostLookups = new HostLookups(),
): Promise<Verdict> {
  const name = host.toLowerCase().replace(/\.+$/, "");
  const written = isWritten(policy, name, port);
  /** Whether a `cls` address is allowed, reached by `name` (and, for a resolved name, at `address`). */
  const allowed = (cls: HostClass, address?: string): boolean => {
    if (cls === "metadata") return false;
    if (reachesThisMachine(cls)) return written && !policy.blockLoopback;
    if (written && (cls !== "link-local" || address === undefined)) return true;
    const byAddress = address !== undefined && hostAllowed(policy.allowHosts, hostOf(address), port);
    if (cls === "link-local") return address === undefined ? hostAllowed(policy.allowHosts, name, port) : byAddress;
    return policy.allowPrivate || byAddress || hostAllowed(policy.allowHosts, name, port);
  };

  const spelled = classifyHost(name);
  if (spelled === "metadata") return { allow: false, cls: "metadata" };
  const literal = ipLiteral(name);
  if (literal !== null) {
    const cls = classifyAddress(name);
    if (cls === null || allowed(cls)) return { allow: true, address: literal };
    return { allow: false, cls, address: literal };
  }
  // `localhost` and `*.localhost` lead to this machine without asking DNS.
  if (spelled !== null && !allowed(spelled)) return { allow: false, cls: spelled, ...(spelled === "loopback" ? { address: "localhost" } : {}) };
  // `localhost` and `*.localhost` are this machine without asking DNS, as
  // browsers treat them; connecting by the name lets Node pick IPv4 or IPv6.
  if (spelled === "loopback") return { allow: true, address: "localhost" };

  const kept = lookups.keptAddresses(name);
  if (kept !== undefined) return openAt(kept);

  let addresses: string[];
  try {
    addresses = await lookups.resolve(name, resolveHost);
  } catch {
    return { allow: true };
  }
  if (addresses.length === 0) return { allow: true };
  for (const address of addresses) {
    if (classifyHost(hostOf(address)) === "metadata") return { allow: false, cls: "metadata", address };
  }
  // Opened by `allowPrivate` or a rule naming the host, not only by a rule
  // naming the address. A link-local address a name leads to never is.
  const openedForName = (cls: HostClass): boolean =>
    cls !== "link-local" && (policy.allowPrivate || hostAllowed(policy.allowHosts, name, port));
  const wasPublic = publicNames?.has(name) === true;
  let refused: { cls: HostClass; address: string } | undefined;
  // Named in the refusal first: without it the address would have opened.
  let rebound: { cls: HostClass; address: string; rebound: true } | undefined;
  /** The allowed private addresses, or those of this machine, in order. */
  const open: string[] = [];
  for (const address of addresses) {
    const cls = classifyAddress(hostOf(address));
    if (cls === null) {
      if (open.length > 0) continue;
      const all = addresses.filter((a) => classifyAddress(hostOf(a)) === null);
      publicNames?.add(name);
      lookups.keep(name, all);
      return openAt(all);
    }
    if (!allowed(cls, address)) refused ??= { cls, address };
    else if (!wasPublic || openedForName(cls)) open.push(address);
    else rebound ??= { cls, address, rebound: true };
  }
  if (open.length > 0) return openAt(open);
  return { allow: false, ...(rebound ?? refused!) };
}
