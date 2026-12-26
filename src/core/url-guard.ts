/**
 * URL safety guard — blocks navigation to dangerous schemes and private networks.
 *
 * Used by MCP tool handlers to validate user-supplied URLs before passing them
 * to Playwright's page.goto(). This prevents SSRF attacks where a malicious MCP
 * client could direct the browser to internal network addresses or local files.
 *
 * The host is normalised before it is classified. The same address has many
 * spellings — `[::ffff:127.0.0.1]`, `[::ffff:7f00:1]`, `app.localhost`,
 * `localhost.` — and a check that compares spellings lets every one it did not
 * list through to a browser that resolves them all to the same place.
 * IPv4 spellings (decimal, octal, hex, short forms) are already canonicalised
 * to dotted-decimal by the WHATWG URL parser; IPv6 hosts are expanded here and
 * any IPv4 address embedded in them is classified as IPv4.
 */

import { judgeHost } from "./net-guard/judge.js";
import { currentNetGuard } from "./net-guard/scope.js";
import { hostAllowed, ignoredHostsNote, isWritten, namesPort, policyFromEnv, type NetGuardPolicy } from "./net-guard/policy.js";
import { howToAllowInRun, wordedForRun } from "./net-guard/settings-text.js";

const ALLOWED_SCHEMES = new Set(["http:", "https:"]);

/**
 * What a host refers to, when it is not a public address.
 * `metadata` is blocked under every configuration; `link-local` opens only
 * where PIXELCHECK_ALLOW_HOSTS names the address itself; the others are
 * allowed by `allowPrivate`.
 */
export type HostClass =
  | "loopback"
  | "unspecified"
  | "private"
  | "link-local"
  | "shared"
  | "metadata";

/**
 * Cloud instance-metadata endpoints. They hand out credentials for the
 * machine's cloud account, so no setting allows them.
 */
const METADATA_IPV4 = new Set([
  "169.254.169.254", // AWS, GCP, Azure, Oracle, DigitalOcean, OpenStack
  "169.254.170.2", // AWS ECS task metadata
  "169.254.170.23", // AWS EKS Pod Identity agent
  "100.100.100.200", // Alibaba Cloud
  "169.254.0.23", // Tencent Cloud (metadata.tencentyun.com)
  "169.254.10.10", // Tencent Cloud (metadata.tencentyun.com)
  "168.63.129.16", // Azure WireServer, which the VM agent talks to
  "192.0.0.192", // Oracle Cloud, the older Compute Classic metadata
]);
const METADATA_HOSTNAMES = new Set([
  "metadata.google.internal",
  "metadata.google.com",
  "metadata", // GCP resolves the bare name through its search domain
  "metadata.tencentyun.com", // Tencent Cloud
]);
/** Metadata over IPv6, as eight 16-bit groups. */
const METADATA_IPV6 = [
  [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254], // AWS IMDS, fd00:ec2::254
  [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0023], // AWS EKS Pod Identity agent, fd00:ec2::23
  [0xfd20, 0x00ce, 0, 0, 0, 0, 0, 0x0254], // GCP, fd20:ce::254 (IPv6-only instances)
  [0xfd00, 0x00c1, 0, 0, 0, 0, 0xa9fe, 0xa9fe], // Oracle Cloud, fd00:c1::a9fe:a9fe (IPv6-only VNICs)
];

/**
 * A blocked address. The first line names the address (cut to 50
 * characters) and says why and whether a retry can help, in at most 200
 * characters; `detail`, when given, follows on the next line with the steps
 * to get past the block.
 */
export class UnsafeUrlError extends Error {
  constructor(url: string, reason: string, detail?: string) {
    const shown = url.length > 50 ? `${url.slice(0, 49)}…` : url;
    const text = `Unsafe URL blocked: ${shown} — ${reason}${detail ? `\n${detail}` : ""}`;
    super(inRun() ? wordedForRun(text) : text);
    this.name = "UnsafeUrlError";
  }
}

/** Whether this is a run started by a command or the library, not an MCP tool call. */
function inRun(): boolean {
  return currentNetGuard()?.policy.run === true;
}

/** Parse a dotted-decimal IPv4 string into four octets, or null. */
function parseIPv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = m.slice(1).map(Number) as [number, number, number, number];
  return octets.every((o) => o <= 255) ? octets : null;
}

function classifyIPv4([a, b, c, d]: [number, number, number, number]): HostClass | null {
  if (METADATA_IPV4.has(`${a}.${b}.${c}.${d}`)) return "metadata";
  if (a === 127) return "loopback";
  if (a === 0) return "unspecified"; // 0.0.0.0/8 reaches this host
  if (a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 169 && b === 254) return "link-local";
  if (a === 100 && b >= 64 && b <= 127) return "shared"; // RFC 6598 carrier-grade NAT
  return null;
}

/**
 * Expand an IPv6 literal (no brackets, no zone) into eight 16-bit groups.
 * Accepts a trailing dotted IPv4 part. Returns null if it is not valid.
 */
function parseIPv6(host: string): number[] | null {
  let text = host;
  const tail: number[] = [];
  const v4 = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(text);
  if (v4) {
    const octets = parseIPv4(v4[1]!);
    if (!octets) return null;
    tail.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    text = text.slice(0, v4.index + 1) + "0:0"; // two placeholder groups, replaced below
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === "") return [];
    const parts = s.split(":");
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };
  const head = toGroups(halves[0]!);
  const rest = halves.length === 2 ? toGroups(halves[1]!) : [];
  if (!head || !rest) return null;
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (tail.length > 0) {
    if (groups.length !== 8) return null;
    // The last two groups are the placeholders; put the IPv4 part there.
    groups = [...groups.slice(0, 6), ...tail];
  }
  return groups.length === 8 ? groups : null;
}

function embeddedIPv4(hi: number, lo: number): [number, number, number, number] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function classifyIPv6(g: number[]): HostClass | null {
  if (METADATA_IPV6.some((m) => g.every((x, i) => x === m[i]))) return "metadata";
  const zeros = (from: number, to: number): boolean =>
    g.slice(from, to).every((x) => x === 0);

  if (zeros(0, 8)) return "unspecified"; // ::
  if (zeros(0, 7) && g[7] === 1) return "loopback"; // ::1

  // Forms that carry an IPv4 address: classify that address.
  // ::ffff:a.b.c.d (IPv4-mapped)
  if (zeros(0, 5) && g[5] === 0xffff) return classifyIPv4(embeddedIPv4(g[6]!, g[7]!));
  // ::ffff:0:a.b.c.d (IPv4-translated)
  if (zeros(0, 4) && g[4] === 0xffff && g[5] === 0) {
    return classifyIPv4(embeddedIPv4(g[6]!, g[7]!));
  }
  // ::a.b.c.d (IPv4-compatible, deprecated)
  if (zeros(0, 6)) return classifyIPv4(embeddedIPv4(g[6]!, g[7]!));
  // 64:ff9b::/96 (NAT64 well-known prefix): the IPv4 address is the last
  // 32 bits.
  if (g[0] === 0x64 && g[1] === 0xff9b && zeros(2, 6)) {
    return classifyIPv4(embeddedIPv4(g[6]!, g[7]!));
  }
  // 64:ff9b:1::/48 (NAT64 local-use, RFC 8215) is not globally reachable, so
  // the whole range is private. Where the IPv4 address sits depends on the
  // prefix length the network chose (RFC 6052: /48, /56, /64 or /96), so a
  // metadata address in any of those positions is refused as metadata.
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) {
    const b = (i: number): number => (i % 2 === 0 ? g[i >> 1]! >> 8 : g[i >> 1]! & 0xff);
    const layouts: Array<[number, number, number, number]> = [
      [b(6), b(7), b(9), b(10)], // /48: bits 48-63 and 72-87
      [b(7), b(9), b(10), b(11)], // /56: bits 56-63 and 72-95
      [b(9), b(10), b(11), b(12)], // /64: bits 72-103
      [b(12), b(13), b(14), b(15)], // /96: bits 96-127
    ];
    return layouts.some((v4) => classifyIPv4(v4) === "metadata") ? "metadata" : "private";
  }
  // 2002::/16 (6to4): the IPv4 address sits in groups 1-2
  if (g[0] === 0x2002) return classifyIPv4(embeddedIPv4(g[1]!, g[2]!));

  if ((g[0]! & 0xffc0) === 0xfe80) return "link-local"; // fe80::/10
  if ((g[0]! & 0xfe00) === 0xfc00) return "private"; // fc00::/7 unique local
  return null;
}

/**
 * Classify a URL hostname (as `new URL(...).hostname` returns it). Returns
 * null for a public host. Exported for tests.
 */
export function classifyHost(hostname: string): HostClass | null {
  // A trailing dot names the same host ("localhost." is localhost).
  const host = hostname.toLowerCase().replace(/\.+$/, "");

  if (host.startsWith("[") && host.endsWith("]")) {
    const groups = parseIPv6(host.slice(1, -1).split("%")[0]!);
    // Unparseable brackets cannot be a public name either.
    return groups ? classifyIPv6(groups) : "private";
  }

  const v4 = parseIPv4(host);
  if (v4) return classifyIPv4(v4);

  if (METADATA_HOSTNAMES.has(host)) return "metadata";
  // Browsers resolve localhost and every *.localhost name to loopback.
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  return null;
}

/**
 * How to get past a block, written for the AI client reading the error: it can
 * relay the setting to its user, or switch to a URL that needs none.
 */
const ALLOW_PRIVATE_HINT =
  "To allow it, set PIXELCHECK_ALLOW_PRIVATE=1 in the PixelCheck MCP server's environment, then restart the MCP client (or the server) so the setting takes effect; this allows every private network. Otherwise use a public URL for the page, such as a deployed preview.";

/**
 * The loopback spellings opened by default: `localhost`, a literal
 * 127.0.0.0/8 address and `[::1]`. Other spellings that reach this machine
 * (`localhost.`, `app.localhost`, `[::ffff:127.0.0.1]`, `0.0.0.0`, `[::]`)
 * are not, so an unusual form cannot stand in for one of these.
 */
export function isExplicitLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]") return true;
  const v4 = parseIPv4(host);
  return v4 !== null && v4[0] === 127;
}

/**
 * `localhost` or a `*.localhost` name: this machine, and a name the browser
 * treats as a secure origin, so its requests carry Fetch Metadata even over
 * plain http. Other names that resolve to this machine do not.
 */
export function isLocalhostName(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  return host === "localhost" || host.endsWith(".localhost");
}

/** PIXELCHECK_BLOCK_LOOPBACK=1 refuses this machine's addresses, whatever else is set. */
export function loopbackBlocked(): boolean {
  return process.env.PIXELCHECK_BLOCK_LOOPBACK === "1";
}

/**
 * Whether a host of this class connects to this machine: loopback, and
 * 0.0.0.0/8 and `[::]`, which the operating system sends to it as well.
 * These are what PIXELCHECK_BLOCK_LOOPBACK refuses.
 */
export function reachesThisMachine(cls: HostClass): boolean {
  return cls === "loopback" || cls === "unspecified";
}

const BLOCKED_LOOPBACK =
  "this machine's addresses are refused because PIXELCHECK_BLOCK_LOOPBACK=1 is set in the server's environment.";

/** The reasons a setting can lift end by pointing at the steps on the next line. */
const REASONS: Record<HostClass, string> = {
  metadata:
    "cloud metadata endpoints hand out the machine's cloud credentials, and no setting allows it.",
  loopback: "this spelling of a local address is not opened; use localhost, 127.0.0.1 or [::1] with the same port.",
  unspecified: "0.0.0.0 and [::] are not opened as a page address; use 127.0.0.1 with the same port.",
  private: "private network addresses are blocked by default; a retry fails until allowed (next line).",
  "link-local": "link-local addresses, where clouds run internal services, are blocked; a retry fails until allowed (next line).",
  shared: "carrier-grade NAT and VPN addresses are blocked by default; a retry fails until allowed (next line).",
};

/**
 * How to look at a local file without `file://`: serve its folder on the
 * loopback interface only. 127.0.0.1 is opened by default.
 */
function localFileSteps(parsed: URL): string {
  const name = parsed.pathname.split("/").pop() ?? "";
  return (
    "In the file's folder run `python3 -m http.server 8000 --bind 127.0.0.1`, " +
    `then open http://127.0.0.1:8000/${name}.`
  );
}

/**
 * How to open a link-local address. PIXELCHECK_ALLOW_PRIVATE does not: clouds
 * run internal services across 169.254.0.0/16, not only at the metadata
 * address, so only an entry naming the address itself opens one.
 */
function linkLocalHint(host: string): string {
  return `To allow it, set PIXELCHECK_ALLOW_HOSTS=${host.slice(0, 41)} in the PixelCheck MCP server's environment and restart it; PIXELCHECK_ALLOW_PRIVATE does not open link-local addresses.`;
}

/** What follows a refusal: how to lift it, where a setting can. */
function hintFor(cls: HostClass, parsed: URL): string | undefined {
  if (cls === "metadata" || cls === "loopback" || cls === "unspecified") return undefined;
  if (inRun()) return howToAllowInRun(parsed.host.slice(0, 61));
  return cls === "link-local" ? linkLocalHint(parsed.hostname) : ALLOW_PRIVATE_HINT;
}

/**
 * Validate that a URL is safe for browser navigation.
 * Throws UnsafeUrlError if the URL uses a disallowed scheme or targets a private network.
 *
 * @param raw - The URL string to validate
 * `localhost`, literal 127.0.0.0/8 addresses and `[::1]` are allowed unless
 * PIXELCHECK_BLOCK_LOOPBACK=1 is set.
 *
 * @param opts.allowPrivate - If true, allow private networks and the other
 *   spellings of this machine (for local development). Cloud metadata
 *   endpoints stay blocked, link-local addresses too, and
 *   PIXELCHECK_BLOCK_LOOPBACK=1 still refuses every address of this machine
 *   (loopback, 0.0.0.0/8 and `[::]`).
 * @param opts.allowLinkLocal - If true, allow a link-local address: a
 *   PIXELCHECK_ALLOW_HOSTS entry names it.
 */
export function assertSafeUrl(
  raw: string,
  opts: { allowPrivate?: boolean; allowLinkLocal?: boolean } = {},
): void {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UnsafeUrlError(raw, "not an absolute URL. Pass one such as https://example.com/.");
  }

  if (parsed.protocol === "file:") {
    throw new UnsafeUrlError(
      raw,
      "local files are not opened; a retry fails the same way. Serve the folder over http (next line).",
      localFileSteps(parsed),
    );
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    const scheme = parsed.protocol.length > 20 ? `${parsed.protocol.slice(0, 19)}…` : parsed.protocol;
    throw new UnsafeUrlError(raw, `only http and https addresses are opened, not "${scheme}". Pass an http(s) URL.`);
  }

  const cls = classifyHost(parsed.hostname);
  if (cls === null) return;
  if (reachesThisMachine(cls) && loopbackBlocked()) throw new UnsafeUrlError(raw, BLOCKED_LOOPBACK);
  // A page on this machine, named the usual way, opens without a setting.
  if (cls === "loopback" && isExplicitLoopback(parsed.hostname)) return;
  if (cls === "link-local" ? opts.allowLinkLocal : cls !== "metadata" && opts.allowPrivate) return;
  throw new UnsafeUrlError(raw, REASONS[cls], hintFor(cls, parsed));
}

/**
 * `assertSafeUrl`, then the same check on the addresses the host resolves
 * to, so a public-looking name that points at a private address
 * (`10.0.0.5.nip.io`) is refused before a browser is started. Settings come
 * from the environment: PIXELCHECK_ALLOW_PRIVATE, which opens private
 * networks but not this machine, PIXELCHECK_ALLOW_HOSTS, which allows named
 * hosts (or host:port) even when private, and PIXELCHECK_BLOCK_LOOPBACK;
 * inside a guard scope, from the scope, which for a run also names the
 * addresses the user wrote. `localhost`, 127.0.0.0/8 and `[::1]` are not looked up. A name that does not resolve is let through; the browser
 * reports it as it always has.
 */
export async function assertSafeUrlResolved(raw: string): Promise<void> {
  const policy = currentNetGuard()?.policy ?? policyFromEnv();
  try {
    await checkResolved(raw, policy);
  } catch (err) {
    // An entry that could not be read may have been meant to allow this host.
    const note = ignoredHostsNote(policy.invalidHosts);
    if (note && err instanceof UnsafeUrlError) err.message += `\n${note}`;
    throw err;
  }
}

async function checkResolved(raw: string, policy: NetGuardPolicy): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    assertSafeUrl(raw);
    return;
  }
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  const spelled = classifyHost(parsed.hostname);
  const named = hostAllowed(policy.allowHosts, parsed.hostname, port);
  // An entry naming this host with its port lets a name that leads to this
  // machine open, behind the proxy's rules for this machine. No entry opens
  // 0.0.0.0 or [::], and an entry without a port opens no local name.
  const localEntry = namesPort(policy.allowHosts, parsed.hostname, port);
  // The user wrote this address for the run: every spelling of it opens.
  const written = isWritten(policy, parsed.hostname, port);
  const thisMachine = spelled !== null && reachesThisMachine(spelled);
  assertSafeUrl(raw, {
    // PIXELCHECK_ALLOW_PRIVATE and an entry open private networks, not this
    // machine: its other spellings open only by an entry with its port.
    allowPrivate: ((policy.allowPrivate || named) && !thisMachine) || (spelled === "loopback" && localEntry) || written,
    allowLinkLocal: named || written,
  });
  if (isExplicitLoopback(parsed.hostname)) return;
  const verdict = await judgeHost(policy, parsed.hostname, port, undefined, currentNetGuard()?.lookups);
  if (verdict.allow) return;
  if (verdict.cls === "loopback" && !policy.blockLoopback && localEntry) {
    if (parsed.protocol === "https:" || isLocalhostName(parsed.hostname)) return;
    const label = (parsed.hostname.split(".")[0] ?? "app").slice(0, 30);
    throw new UnsafeUrlError(
      raw,
      `resolves to this machine, and over plain http the guard cannot tell this page's requests from another site's at this name.`,
      `Open it as http://localhost:${port}/ or http://${label}.localhost:${port}/ (the browser marks requests to those), or over https.`,
    );
  }
  const via = verdict.address && spelled === null ? `resolves to ${verdict.address.slice(0, 39)}: ` : "";
  const thisMachineBlocked = policy.blockLoopback === true && reachesThisMachine(verdict.cls);
  throw new UnsafeUrlError(
    raw,
    `${via}${thisMachineBlocked ? BLOCKED_LOOPBACK : REASONS[verdict.cls]}`,
    resolvedHint(verdict.cls, thisMachineBlocked, parsed, port, verdict.address),
  );
}

/** What follows a refusal of the address a name resolved to. */
function resolvedHint(cls: HostClass, thisMachineBlocked: boolean, parsed: URL, port: number, address?: string): string | undefined {
  if (cls === "metadata" || thisMachineBlocked || cls === "unspecified") return undefined;
  if (inRun()) {
    // A name leads to a link-local address only by the address itself.
    const at = cls === "link-local" && address ? `${address.includes(":") ? `[${address}]` : address}:${port}` : `${parsed.hostname.slice(0, 41)}:${port}`;
    return howToAllowInRun(at);
  }
  if (cls === "link-local") return linkLocalHint(address ? (address.includes(":") ? `[${address}]` : address) : parsed.hostname);
  if (cls === "loopback") {
    const entry = `PIXELCHECK_ALLOW_HOSTS=${parsed.hostname.slice(0, 41)}:${port}`;
    if (parsed.protocol === "https:") return `To open it by this name, set ${entry} in the PixelCheck MCP server's environment and restart it. ${NAME_FOLLOWS_DNS}`;
    const label = (parsed.hostname.split(".")[0] ?? "app").slice(0, 30);
    return `Open it as http://localhost:${port}/ or http://${label}.localhost:${port}/ instead; by this name it opens only over https, with ${entry} set. ${NAME_FOLLOWS_DNS}`;
  }
  if (classifyHost(parsed.hostname) !== null) return `${ALLOW_PRIVATE_HINT} PIXELCHECK_ALLOW_HOSTS=${parsed.host} allows only this host.`;
  return `${ALLOW_PRIVATE_HINT} PIXELCHECK_ALLOW_HOSTS=${parsed.host} allows only this name. ${NAME_FOLLOWS_DNS}`;
}

/**
 * An entry naming a host allows it at whatever private address the name
 * resolves to, now or later, so a hint that suggests one says so: whoever
 * controls the name's DNS can point it at another machine on the network.
 */
export const NAME_FOLLOWS_DNS =
  "An entry for a name allows it at any private address the name resolves to, now or later, so add one only for a name you control.";
