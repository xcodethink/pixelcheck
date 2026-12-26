/**
 * What the network guard lets a page reach, read from the environment once
 * per tool call of the MCP server and once per unit of a run (run-guard.ts),
 * which also opens the addresses the user wrote ({@link writtenRules}).
 *
 * - `PIXELCHECK_ALLOW_PRIVATE=1` allows every private network, but not
 *   link-local addresses and not this machine, which only the proxy's
 *   rules for this machine open.
 * - `PIXELCHECK_BLOCK_LOOPBACK=1` refuses this machine's addresses, whatever
 *   else is set.
 * - `PIXELCHECK_ALLOW_HOSTS` allows named hosts even when they are private:
 *   a comma- or space-separated list of `host` or `host:port` entries, such
 *   as `staging.internal, 10.0.0.5:8080, [fd00::1]:3000`. A link-local
 *   address opens only when an entry names the address itself. An entry for
 *   this machine needs its port (`localhost:8080`, `app.localhost:3000`)
 *   and goes by the rules for this machine; one without a port, or naming
 *   0.0.0.0 or [::], is ignored and named in refusals.
 * - `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` (either case) name the proxy
 *   the guard forwards through, as most command-line tools read them: an
 *   `http://` or `socks5://` one. The guard opens a tunnel through it to the
 *   address it judged, so the proxy never looks a name up again.
 * - `PIXELCHECK_UPSTREAM_RESOLVES=1` hands that proxy the name instead, so
 *   it looks the name up itself: for a proxy that allows tunnels only to
 *   names or to port 443, or a machine that cannot look names up. The
 *   proxy must then refuse private and local addresses itself.
 * - `PIXELCHECK_USE_SYSTEM_PROXY=1` takes the proxy from the network
 *   settings of macOS or Windows when no proxy variable is set.
 *
 * Cloud metadata endpoints stay blocked under every setting.
 */
import { classifyHost, isExplicitLoopback, isLocalhostName, reachesThisMachine } from "../url-guard.js";
import { isOwnAddress } from "./own-addresses.js";

export interface HostRule {
  /** Lower-case hostname, IPv4 address, or bracketed IPv6 address, as `URL.hostname` gives it. */
  host: string;
  /** Only this port, when given. */
  port?: number;
}

export interface UpstreamProxies {
  /** For `https://` and `wss://` targets (CONNECT). */
  https?: URL;
  /** For `http://` and `ws://` targets. */
  http?: URL;
  /** NO_PROXY entries, lower case: `host`, `.domain`, `host:port`, or `*`. */
  noProxy: string[];
}

export interface NetGuardPolicy {
  allowPrivate: boolean;
  /** PIXELCHECK_BLOCK_LOOPBACK=1: this machine's addresses (loopback, 0.0.0.0/8, `[::]`) are refused even where other settings allow them. */
  blockLoopback?: boolean;
  /** PIXELCHECK_ALLOW_HOSTS entries that are not `host` or `host:port`; ignored, and named in refusals. */
  invalidHosts?: string[];
  allowHosts: HostRule[];
  upstream: UpstreamProxies;
  /**
   * PIXELCHECK_UPSTREAM_RESOLVES=1: send the upstream proxy the name and
   * let it look the name up. Otherwise the guard tunnels to the address it
   * judged, and does not send a name this machine could not look up.
   */
  upstreamResolves?: boolean;
  /**
   * PIXELCHECK_USE_SYSTEM_PROXY=1: with no proxy variable set, use the proxy
   * of the system's network settings (macOS and Windows; system-proxy.ts).
   */
  useSystemProxy?: boolean;
  /**
   * The addresses the user wrote for a run ({@link writtenRules}): open to
   * every request of the run, on their port, whatever kind they are.
   */
  written?: HostRule[];
  /**
   * This is a run started by a command or the library, not an MCP tool call:
   * nobody but the user chose where it starts, and messages speak of the
   * environment instead of the MCP server's.
   */
  run?: true;
  /** How long a plain request may sit idle, instead of the guard's own limit. */
  idleLimitMs?: number;
}

/** Normalise a host the way `URL.hostname` does, or null when it is not a host. */
export function normalHost(raw: string): string | null {
  const text = raw.trim();
  if (text === "") return null;
  try {
    const host = new URL(`http://${text.includes(":") && !text.startsWith("[") ? `[${text}]` : text}/`).hostname;
    return host.replace(/\.+$/, "") || null;
  } catch {
    return null;
  }
}

/** Parse one PIXELCHECK_ALLOW_HOSTS entry, or null when it is not `host` or `host:port`. */
export function parseHostRule(entry: string): HostRule | null {
  const text = entry.trim();
  if (text === "" || /[/?#@\s]/.test(text)) return null;
  let url: URL;
  try {
    url = new URL(`http://${text}/`);
  } catch {
    // A bare IPv6 address without brackets.
    const host = normalHost(text);
    return host ? { host } : null;
  }
  const host = url.hostname.replace(/\.+$/, "");
  if (!host) return null;
  // `URL` drops port 80 as the http default; keep it when it was written.
  const written = /:(\d{1,5})$/.exec(text);
  const port = url.port ? Number(url.port) : written ? Number(written[1]) : undefined;
  return port === undefined ? { host } : { host, port };
}

/**
 * Whether a rule for this machine can do nothing: without a port it would
 * open every local port, and only localhost, 127.0.0.0/8, [::1] and
 * `*.localhost` names are opened under a rule; 0.0.0.0, [::] and other
 * spellings (`[::ffff:127.0.0.1]`) are not.
 */
function unusableLocalRule(rule: HostRule): boolean {
  const cls = classifyHost(rule.host);
  if (cls === null || !reachesThisMachine(cls)) return false;
  return rule.port === undefined || !(isExplicitLoopback(rule.host) || isLocalhostName(rule.host));
}

export function parseAllowHosts(value: string | undefined): { rules: HostRule[]; invalid: string[] } {
  const rules: HostRule[] = [];
  const invalid: string[] = [];
  for (const entry of (value ?? "").split(/[,\s]+/)) {
    if (entry === "") continue;
    const rule = parseHostRule(entry);
    if (rule && !unusableLocalRule(rule)) rules.push(rule);
    else invalid.push(entry);
  }
  return { rules, invalid };
}

/** Whether `host` (as `URL.hostname` gives it) on `port` is named by a rule. */
export function hostAllowed(rules: readonly HostRule[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return rules.some((r) => r.host === h && (r.port === undefined || r.port === port));
}

/**
 * Whether a rule names `host` with exactly this `port`. A name that leads to
 * this machine is opened only by such a rule, and then behind the proxy's
 * rules for this machine; a rule without a port would open every port.
 */
export function namesPort(rules: readonly HostRule[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return rules.some((r) => r.host === h && r.port === port);
}

/**
 * The rules for the http(s) URLs a user wrote: each opens its host on its
 * port. One written without a port opens the host's ports 80 and 443, since
 * a site often sends one to the other.
 */
export function writtenRules(urls: readonly string[]): HostRule[] {
  const rules = new Map<string, HostRule>();
  for (const raw of urls) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      continue;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    const host = url.hostname.replace(/\.+$/, "");
    if (host === "") continue;
    for (const port of url.port ? [Number(url.port)] : [80, 443]) rules.set(`${host}:${port}`, { host, port });
  }
  return [...rules.values()];
}

/** Whether `host` spells this machine itself: a loopback address, 0.0.0.0, [::], one of its own addresses, or a localhost name. */
function spellsThisMachine(host: string): boolean {
  const cls = classifyHost(host);
  return (cls !== null && reachesThisMachine(cls)) || isOwnAddress(host);
}

/**
 * Whether the user wrote `host:port` for this run. An address of this
 * machine counts under each of its spellings, since the same server answers
 * them (a page at 0.0.0.0:3000 calling localhost:3000); a name that only
 * resolves to this machine counts as itself, since anyone can point a name
 * here. Cloud metadata is refused before this is asked.
 */
export function isWritten(policy: NetGuardPolicy, host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return (policy.written ?? []).some(
    (r) => r.port === port && (r.host === h || (spellsThisMachine(r.host) && spellsThisMachine(h))),
  );
}

/** A proxy address as URL; a bare `host:port` is taken as http://. Undefined when empty or not a URL. */
export function proxyUrl(value: string | undefined): URL | undefined {
  if (!value || value.trim() === "") return undefined;
  const text = value.trim();
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
  } catch {
    return undefined;
  }
}

/**
 * The scheme of the stand-in for a proxy variable whose value is not an
 * address (`http://proxy:99999`, two addresses joined by a comma). The guard
 * refuses what that variable covers and names it, instead of going around
 * the proxy the user meant to set. The variable's name is the URL's path.
 */
export const UNREADABLE_PROXY_SCHEME = "pixelcheck-unreadable:";

/** Whether the guard can forward through this proxy. */
export function chainable(proxy: URL): boolean {
  return proxy.protocol === "http:" || proxy.protocol === "socks5:";
}

/**
 * A proxy variable as it is set: the upper-case name first, then the
 * lower-case one. A variable set to an empty or blank string counts as not
 * set, so an empty `HTTPS_PROXY` does not hide `https_proxy`.
 */
export function proxyVariable(
  env: NodeJS.ProcessEnv,
  name: string,
): { name: string; value: string } | undefined {
  for (const n of [name, name.toLowerCase()]) {
    const value = env[n];
    if (value !== undefined && value.trim() !== "") return { name: n, value };
  }
  return undefined;
}

export function upstreamFromEnv(env: NodeJS.ProcessEnv): UpstreamProxies {
  // The first of `names` that is set, read; one that cannot be read stands for itself.
  const proxyFrom = (...names: string[]): URL | undefined => {
    for (const name of names) {
      const found = proxyVariable(env, name);
      if (!found) continue;
      return proxyUrl(found.value) ?? new URL(`${UNREADABLE_PROXY_SCHEME}${found.name}`);
    }
    return undefined;
  };
  const https = proxyFrom("HTTPS_PROXY", "ALL_PROXY");
  const http = proxyFrom("HTTP_PROXY", "ALL_PROXY");
  const noProxy = (proxyVariable(env, "NO_PROXY")?.value ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return { https, http, noProxy };
}

/** An IPv6 address in the form `URL.hostname` gives it, without brackets; the text itself when it is not one. */
function canonicalIPv6(text: string): string {
  try {
    return new URL(`http://[${text}]/`).hostname.slice(1, -1);
  } catch {
    return text;
  }
}

/**
 * A NO_PROXY entry's host and port: `[v6]:port`, `[v6]` and a bare IPv6
 * address (more than one colon, so no port) as well as `host` and `host:port`.
 */
function noProxyEntry(raw: string): { host: string; port?: number } {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
  if (bracketed) return { host: canonicalIPv6(bracketed[1]!), ...(bracketed[2] ? { port: Number(bracketed[2]) } : {}) };
  if ((raw.match(/:/g) ?? []).length > 1) return { host: canonicalIPv6(raw) };
  const m = /^(.*?)(?::(\d+))?$/.exec(raw);
  return { host: m?.[1] ?? "", ...(m?.[2] ? { port: Number(m[2]) } : {}) };
}

/** Whether NO_PROXY says to reach `host:port` directly. */
export function bypassesUpstream(noProxy: readonly string[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  for (const raw of noProxy) {
    if (raw === "*") return true;
    const entry = noProxyEntry(raw);
    const entryHost = entry.host.replace(/^\*?\./, ".");
    const entryPort = entry.port;
    if (entryPort !== undefined && entryPort !== port) continue;
    if (entryHost.startsWith(".")) {
      if (h.endsWith(entryHost) || h === entryHost.slice(1)) return true;
    } else if (h === entryHost || h.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

/** Up to five entries, quoted and cut, and how many more there are. */
function listEntries(entries: readonly string[]): string {
  const shown = entries.slice(0, 5).map((e) => JSON.stringify(e.length > 60 ? `${e.slice(0, 59)}…` : e));
  return `${shown.join(", ")}${entries.length > 5 ? ` and ${entries.length - 5} more` : ""}`;
}

/** A line naming the PIXELCHECK_ALLOW_HOSTS entries that were ignored, and why, or undefined when there are none. */
export function ignoredHostsNote(invalid: readonly string[] | undefined): string | undefined {
  if (!invalid || invalid.length === 0) return undefined;
  const malformed = invalid.filter((e) => parseHostRule(e) === null);
  const local = invalid.filter((e) => parseHostRule(e) !== null);
  const parts: string[] = [];
  if (malformed.length > 0) {
    const one = malformed.length === 1;
    parts.push(
      `PIXELCHECK_ALLOW_HOSTS has ${one ? "an entry" : "entries"} that ${one ? "is" : "are"} not host or host:port ` +
        `and ${one ? "was" : "were"} ignored: ${listEntries(malformed)}.`,
    );
  }
  if (local.length > 0) {
    const one = local.length === 1;
    parts.push(
      `PIXELCHECK_ALLOW_HOSTS has ${one ? "an entry" : "entries"} for this machine that ${one ? "was" : "were"} ignored: ` +
        `${listEntries(local)}. Name a local server with its port as localhost, 127.0.0.1, [::1] or a *.localhost name, such as localhost:8080.`,
    );
  }
  return parts.join(" ");
}

/** The policy for this process's environment, read afresh on every call. */
export function policyFromEnv(): NetGuardPolicy & { invalidHosts: string[] } {
  const { rules, invalid } = parseAllowHosts(process.env.PIXELCHECK_ALLOW_HOSTS);
  return {
    allowPrivate: process.env.PIXELCHECK_ALLOW_PRIVATE === "1",
    blockLoopback: process.env.PIXELCHECK_BLOCK_LOOPBACK === "1",
    allowHosts: rules,
    upstream: upstreamFromEnv(process.env),
    upstreamResolves: process.env.PIXELCHECK_UPSTREAM_RESOLVES === "1",
    useSystemProxy: process.env.PIXELCHECK_USE_SYSTEM_PROXY === "1",
    invalidHosts: invalid,
  };
}
