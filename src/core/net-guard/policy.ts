/**
 * What the network guard lets a page reach, read from the MCP server's
 * environment once per tool call.
 *
 * - `PIXELCHECK_ALLOW_PRIVATE=1` allows every private network and every
 *   spelling of this machine.
 * - `PIXELCHECK_BLOCK_LOOPBACK=1` refuses this machine's addresses, whatever
 *   else is set.
 * - `PIXELCHECK_ALLOW_HOSTS` allows named hosts even when they are private:
 *   a comma- or space-separated list of `host` or `host:port` entries, such
 *   as `staging.internal, 10.0.0.5:8080, [fd00::1]:3000`.
 * - `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` (either case) name the proxy
 *   the guard forwards through, as most command-line tools read them.
 *
 * Cloud metadata endpoints stay blocked under every setting.
 */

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
  /** PIXELCHECK_BLOCK_LOOPBACK=1: loopback is refused even where other settings allow it. */
  blockLoopback?: boolean;
  allowHosts: HostRule[];
  upstream: UpstreamProxies;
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

export function parseAllowHosts(value: string | undefined): { rules: HostRule[]; invalid: string[] } {
  const rules: HostRule[] = [];
  const invalid: string[] = [];
  for (const entry of (value ?? "").split(/[,\s]+/)) {
    if (entry === "") continue;
    const rule = parseHostRule(entry);
    if (rule) rules.push(rule);
    else invalid.push(entry);
  }
  return { rules, invalid };
}

/** Whether `host` (as `URL.hostname` gives it) on `port` is named by a rule. */
export function hostAllowed(rules: readonly HostRule[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return rules.some((r) => r.host === h && (r.port === undefined || r.port === port));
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

export function upstreamFromEnv(env: NodeJS.ProcessEnv): UpstreamProxies {
  const pick = (name: string): string | undefined => env[name] ?? env[name.toLowerCase()];
  const https = proxyUrl(pick("HTTPS_PROXY")) ?? proxyUrl(pick("ALL_PROXY"));
  const http = proxyUrl(pick("HTTP_PROXY")) ?? proxyUrl(pick("ALL_PROXY"));
  const noProxy = (pick("NO_PROXY") ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return { https, http, noProxy };
}

/** Whether NO_PROXY says to reach `host:port` directly. */
export function bypassesUpstream(noProxy: readonly string[], host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  for (const raw of noProxy) {
    if (raw === "*") return true;
    const m = /^(.*?)(?::(\d+))?$/.exec(raw.replace(/^\[|\]$/g, ""));
    const entryHost = (m?.[1] ?? "").replace(/^\*?\./, ".");
    const entryPort = m?.[2] ? Number(m[2]) : undefined;
    if (entryPort !== undefined && entryPort !== port) continue;
    if (entryHost.startsWith(".")) {
      if (h.endsWith(entryHost) || h === entryHost.slice(1)) return true;
    } else if (h === entryHost || h.endsWith(`.${entryHost}`)) {
      return true;
    }
  }
  return false;
}

/** The policy for this process's environment, read afresh on every call. */
export function policyFromEnv(): NetGuardPolicy & { invalidHosts: string[] } {
  const { rules, invalid } = parseAllowHosts(process.env.PIXELCHECK_ALLOW_HOSTS);
  return {
    allowPrivate: process.env.PIXELCHECK_ALLOW_PRIVATE === "1",
    blockLoopback: process.env.PIXELCHECK_BLOCK_LOOPBACK === "1",
    allowHosts: rules,
    upstream: upstreamFromEnv(process.env),
    invalidHosts: invalid,
  };
}
