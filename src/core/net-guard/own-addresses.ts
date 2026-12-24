/**
 * The addresses of this machine's own network interfaces.
 *
 * A server listening on every interface (0.0.0.0 or [::], as many
 * development servers and published container ports do) answers on the
 * machine's network addresses as well as on 127.0.0.1. Judged by its class
 * alone, such an address is a private network address, opened by
 * PIXELCHECK_ALLOW_PRIVATE, or, for a global IPv6 address, a public one
 * open to every page. A page from another site could then reach this
 * machine's servers at that address, or point a name of its own at it, and
 * read them. The guard counts these addresses as this machine instead, so
 * they go by the same rules as 127.0.0.1.
 *
 * The list is read from `os.networkInterfaces()` and kept for a few
 * seconds, since it changes when a network or VPN comes up or goes down.
 */
import * as os from "node:os";

const TTL_MS = 5_000;

let cached: { at: number; set: ReadonlySet<string> } | undefined;
let override: ReadonlySet<string> | null = null;

/** Tests set the machine's addresses; production code never calls this. */
export function _setOwnAddressesForTests(addresses: readonly string[] | null): void {
  override = addresses === null ? null : new Set(addresses.map(normalize));
  cached = undefined;
}

/**
 * An address as compared here: without brackets or an IPv6 zone, lower
 * case, and an IPv4-mapped IPv6 address as its IPv4 form.
 */
function normalize(address: string): string {
  let a = address.trim().toLowerCase();
  if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
  const zone = a.indexOf("%");
  if (zone >= 0) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  return mapped ? mapped[1]! : a;
}

function read(): ReadonlySet<string> {
  const set = new Set<string>();
  let interfaces: ReturnType<typeof os.networkInterfaces>;
  try {
    interfaces = os.networkInterfaces();
  } catch {
    return set;
  }
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) set.add(normalize(info.address));
  }
  return set;
}

function ownAddresses(): ReadonlySet<string> {
  if (override) return override;
  const now = Date.now();
  if (!cached || now - cached.at > TTL_MS) cached = { at: now, set: read() };
  return cached.set;
}

/** Whether `address` (an IP, IPv6 with or without brackets) is one of this machine's own. */
export function isOwnAddress(address: string): boolean {
  return ownAddresses().has(normalize(address));
}
