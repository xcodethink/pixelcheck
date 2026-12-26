/**
 * Whether this machine's own network settings name a proxy.
 *
 * Chromium goes through the proxy the operating system is set to, unless it
 * is started with one of its own, as the network guard starts it. The guard
 * reads only the proxy variables of the environment, so on such a machine
 * turning it on would send a page's requests straight out: they may then
 * fail, or leave from another place than the user expects. A run asks here
 * first (run-guard.ts).
 *
 * The settings are read with the system's own tools. When they cannot be
 * read, or take too long, the answer is that there is no such proxy.
 *
 * With PIXELCHECK_USE_SYSTEM_PROXY=1 and no proxy variable set, the guard
 * itself forwards through that proxy, on macOS and Windows
 * ({@link systemRoute}). It then follows the settings as Chromium would: a
 * proxy per kind of address, and the hosts to reach directly. What it cannot
 * follow (a configuration script, automatic discovery, a proxy it cannot
 * forward through, settings that cannot be read) refuses the requests and is
 * named, as with a proxy variable: nothing goes around a proxy silently.
 */
import { execFile } from "node:child_process";

import { chainable } from "./policy.js";

export interface SystemProxy {
  /** Where it is set, as a message names it. */
  where: string;
  /** Its address, when it is one plain http proxy that HTTPS_PROXY can name. */
  address?: string;
}

/** What the network settings say about the proxy to use, for the guard to follow. */
export interface SystemRoute {
  /** Where it is set, as a message names it. */
  where: string;
  /** For `https://` and `wss://` targets, and `ws://` ones, which also need a tunnel; none: directly. */
  https?: URL;
  /** For `http://` targets; none: directly. */
  http?: URL;
  /** The hosts to reach directly, as the settings write them. */
  direct: readonly string[];
  /** Whether names without a dot are reached directly. */
  plainNamesDirect: boolean;
  /** Why the guard cannot follow the settings, completing "the proxy in <where> …". */
  problem?: string;
}

/** The scheme of the stand-in for the system's proxy when the guard cannot follow the settings; its path is where they are. */
export const SYSTEM_PROXY_SCHEME = "pixelcheck-system:";

export const SYSTEM_PROXY_AUTOMATIC = "is chosen by a configuration script or by automatic discovery, which PixelCheck does not run";
export const SYSTEM_PROXY_UNREAD = "could not be read";
export const SYSTEM_PROXY_OTHER_KIND = "is neither an HTTP nor a SOCKS5 proxy, the kinds the network guard can forward through";
export const SYSTEM_PROXY_ELSEWHERE = "was not read: PixelCheck does that on macOS and Windows";

/** What to do when the guard cannot follow the system's settings. */
export const SYSTEM_PROXY_FIX =
  "Set HTTPS_PROXY and HTTP_PROXY to the proxy instead, or leave PIXELCHECK_USE_SYSTEM_PROXY unset to connect directly, in the PixelCheck MCP server's environment and restart the server.";

const READ_LIMIT_MS = 2_000;

/** What `file` prints, or undefined when it fails or takes too long. */
function printed(file: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: READ_LIMIT_MS, windowsHide: true, encoding: "utf8" }, (err, stdout) => resolve(err ? undefined : stdout));
  });
}

async function output(file: string, args: string[]): Promise<string> {
  return (await printed(file, args)) ?? "";
}

const SCUTIL: [string, string[]] = ["/usr/sbin/scutil", ["--proxy"]];
const INTERNET_SETTINGS: [string, string[]] = ["reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"]];

/** `http://host:port`, or undefined when the two do not make an address. */
function httpAddress(host: string | undefined, port: string | undefined): string | undefined {
  if (!host) return undefined;
  try {
    const url = new URL(`http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}${port ? `:${port}` : ""}`);
    return url.username ? undefined : url.origin;
  } catch {
    return undefined;
  }
}

/** Read what `scutil --proxy` prints. */
export function parseScutil(text: string): SystemProxy | undefined {
  const value = (key: string): string | undefined => new RegExp(`^\\s*${key} : (.+)$`, "m").exec(text)?.[1]?.trim();
  const on = (key: string): boolean => value(key) === "1";
  const where = "macOS network settings";
  const automatic = on("ProxyAutoConfigEnable") || on("ProxyAutoDiscoveryEnable");
  for (const kind of ["HTTPS", "HTTP"]) {
    if (!on(`${kind}Enable`)) continue;
    const address = automatic ? undefined : httpAddress(value(`${kind}Proxy`), value(`${kind}Port`));
    return { where, ...(address ? { address } : {}) };
  }
  return automatic || on("SOCKSEnable") ? { where } : undefined;
}

/** Read what `reg query` prints of the Internet Settings key. */
export function parseWindowsProxy(text: string): SystemProxy | undefined {
  const value = (name: string): string | undefined => new RegExp(`^\\s*${name}\\s+REG_\\w+[ \\t]+(\\S.*?)\\s*$`, "m").exec(text)?.[1];
  const where = "Windows Internet settings";
  const automatic = value("AutoConfigURL") !== undefined;
  if (Number(value("ProxyEnable") ?? 0) !== 1) return automatic ? { where } : undefined;
  // One proxy for everything (`host:port`), or one per scheme (`http=…;https=…`).
  const server = value("ProxyServer") ?? "";
  const perScheme = new Map(
    server
      .split(";")
      .filter((part) => part.includes("="))
      .map((part) => part.split("=", 2) as [string, string]),
  );
  const chosen = perScheme.size > 0 ? (perScheme.get("https") ?? perScheme.get("http")) : server;
  const m = /^(?:http:\/\/)?([^/:]+):(\d+)$/.exec(chosen ?? "");
  const address = !automatic && m ? httpAddress(m[1], m[2]) : undefined;
  return { where, ...(address ? { address } : {}) };
}

/** Read what `gsettings get org.gnome.system.proxy mode` prints. */
export function parseGnomeProxy(text: string): SystemProxy | undefined {
  return /'(manual|auto)'/.test(text) ? { where: "GNOME network settings" } : undefined;
}

async function read(): Promise<SystemProxy | undefined> {
  if (process.platform === "darwin") return parseScutil(await output(...SCUTIL));
  if (process.platform === "win32") return parseWindowsProxy(await output(...INTERNET_SETTINGS));
  // Elsewhere Chromium takes a desktop's settings only on that desktop, and
  // otherwise the proxy variables, which the guard reads as well.
  if (/gnome|unity|cinnamon|pantheon|deepin|ukui/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")) {
    return parseGnomeProxy(await output("gsettings", ["get", "org.gnome.system.proxy", "mode"]));
  }
  return undefined;
}

let override: SystemProxy | null | undefined;

/** Tests say what the system's settings are (null: no proxy); undefined reads them again. Production code never sets this. */
export function _setSystemProxyForTests(proxy: SystemProxy | null | undefined): void {
  override = proxy;
}

/** The proxy this machine's network settings name, if any. */
export async function systemProxy(): Promise<SystemProxy | undefined> {
  if (override !== undefined) return override ?? undefined;
  return read();
}

/** `scheme://host:port` as a proxy the guard can forward through, or undefined. */
function proxyAt(scheme: "http" | "socks5", host: string | undefined, port: string | undefined): URL | undefined {
  const address = httpAddress(host, port);
  return address === undefined ? undefined : new URL(address.replace(/^http:/, `${scheme}:`));
}

/** Read what `scutil --proxy` prints, for the guard to follow. Undefined when no proxy is set. */
export function scutilRoute(text: string): SystemRoute | undefined {
  // Two spaces: the settings in use. Deeper lines are those of one interface.
  const value = (key: string): string | undefined => new RegExp(`^ {2}${key} : (.+)$`, "m").exec(text)?.[1]?.trim();
  const on = (key: string): boolean => value(key) === "1";
  const route = { where: "macOS network settings", direct: [] as string[], plainNamesDirect: on("ExcludeSimpleHostnames") };
  if (on("ProxyAutoConfigEnable") || on("ProxyAutoDiscoveryEnable")) return { ...route, problem: SYSTEM_PROXY_AUTOMATIC };
  const proxy = (kind: string, scheme: "http" | "socks5"): URL | undefined =>
    on(`${kind}Enable`) ? proxyAt(scheme, value(`${kind}Proxy`), value(`${kind}Port`)) : undefined;
  if (!["HTTPS", "HTTP", "SOCKS"].some((kind) => on(`${kind}Enable`))) return undefined;
  const socks = proxy("SOCKS", "socks5");
  const https = proxy("HTTPS", "http") ?? socks;
  const http = proxy("HTTP", "http") ?? socks;
  if (!https && !http) return { ...route, problem: SYSTEM_PROXY_UNREAD };
  const list = /^ {2}ExceptionsList : <array> \{\n([\s\S]*?)^ {2}\}/m.exec(text)?.[1] ?? "";
  const direct = [...list.matchAll(/^\s*\d+ : (.+)$/gm)].map((m) => m[1]!.trim());
  return { ...route, direct, ...(https ? { https } : {}), ...(http ? { http } : {}) };
}

/** Read what `reg query` prints of the Internet Settings key, for the guard to follow. Undefined when no proxy is set. */
export function windowsRoute(text: string): SystemRoute | undefined {
  const value = (name: string): string | undefined => new RegExp(`^\\s*${name}\\s+REG_\\w+[ \\t]+(\\S.*?)\\s*$`, "m").exec(text)?.[1];
  const route = { where: "Windows Internet settings", direct: [] as string[], plainNamesDirect: false };
  if (value("AutoConfigURL") !== undefined) return { ...route, problem: SYSTEM_PROXY_AUTOMATIC };
  if (Number(value("ProxyEnable") ?? 0) !== 1) return undefined;
  const entries = (value("ProxyServer") ?? "").split(";").map((e) => e.trim()).filter(Boolean);
  // `host:port` for everything, or one per kind: `http=…;https=…;socks=…`.
  const of = (kind: string): string | undefined => entries.find((e) => e.toLowerCase().startsWith(`${kind}=`))?.slice(kind.length + 1);
  const all = entries.find((e) => !e.includes("="));
  const socks = of("socks");
  // Windows means SOCKS4 when it names no version.
  const others = socks === undefined || /:\/\//.test(socks) ? socks : `socks4://${socks}`;
  const wanted = { https: all ?? of("https") ?? others, http: all ?? of("http") ?? others };
  const found: { https?: URL; http?: URL } = {};
  for (const kind of ["https", "http"] as const) {
    const written = wanted[kind];
    if (written === undefined) continue;
    let url: URL;
    try {
      url = new URL(/:\/\//.test(written) ? written : `http://${written}`);
    } catch {
      return { ...route, problem: SYSTEM_PROXY_UNREAD };
    }
    if (!chainable(url)) return { ...route, problem: SYSTEM_PROXY_OTHER_KIND };
    found[kind] = url;
  }
  if (!found.https && !found.http) return { ...route, problem: SYSTEM_PROXY_UNREAD };
  const exceptions = (value("ProxyOverride") ?? "").split(/[;\s]+/).filter(Boolean);
  return {
    ...route,
    ...found,
    direct: exceptions.filter((e) => e.toLowerCase() !== "<local>"),
    plainNamesDirect: exceptions.some((e) => e.toLowerCase() === "<local>"),
  };
}

/** `10.0.0.0/8`, and `169.254/16` as macOS writes it, as a number and a mask. */
function ipv4Range(rule: string): { base: number; mask: number } | undefined {
  const m = /^(\d{1,3}(?:\.\d{1,3}){0,3})\/(\d{1,2})$/.exec(rule);
  const bits = Number(m?.[2]);
  if (!m || bits > 32) return undefined;
  const mask = bits === 0 ? 0 : (-1 << (32 - bits)) >>> 0;
  return { base: (ipv4Number(m[1]!.split(".").concat(["0", "0", "0"]).slice(0, 4).join(".")) & mask) >>> 0, mask };
}

function ipv4Number(address: string): number {
  return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}

/**
 * Whether the settings say to reach `host:port` directly. As in Chromium, a
 * rule is a host, a pattern with `*`, or a range that an address in the URL
 * falls in; the addresses a name leads to do not count.
 */
export function systemGoesDirect(route: SystemRoute, host: string, port: number): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const address = /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
  if (route.plainNamesDirect && !/[.:]/.test(h)) return true;
  return route.direct.some((raw) => {
    const written = raw.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
    const range = ipv4Range(written);
    if (range) return address && ((ipv4Number(h) & range.mask) >>> 0) === range.base;
    const m = /^(\[[^\]]*\]|[^:]*|.*:.*:.*?)(?::(\d+))?$/.exec(written);
    if (m?.[2] !== undefined && Number(m[2]) !== port) return false;
    const pattern = (m?.[1] ?? written).replace(/^\[|\]$/g, "").replace(/^\./, "*.");
    return new RegExp(`^${pattern.split("*").map((part) => part.replace(/[^a-z0-9]/g, "\\$&")).join(".*")}$`).test(h);
  });
}

/** The proxy the settings name for a request, a stand-in when the guard cannot follow them, or undefined to connect directly. */
export function systemUpstream(route: SystemRoute, tunnel: boolean, host: string, port: number): URL | undefined {
  if (route.problem) return new URL(`${SYSTEM_PROXY_SCHEME}${route.where}`);
  if (systemGoesDirect(route, host, port)) return undefined;
  return tunnel ? route.https : route.http;
}

let routeOverride: SystemRoute | null | undefined;

/** Tests say what the settings are (null: no proxy); undefined reads them again. Production code never sets this. */
export function _setSystemRouteForTests(route: SystemRoute | null | undefined): void {
  routeOverride = route;
}

/** The system's proxy settings as they are now, for PIXELCHECK_USE_SYSTEM_PROXY=1; undefined when no proxy is set. */
export async function systemRoute(): Promise<SystemRoute | undefined> {
  if (routeOverride !== undefined) return routeOverride ?? undefined;
  const reader =
    process.platform === "darwin"
      ? { from: SCUTIL, parse: scutilRoute, where: "macOS network settings" }
      : process.platform === "win32"
        ? { from: INTERNET_SETTINGS, parse: windowsRoute, where: "Windows Internet settings" }
        : undefined;
  if (reader) {
    const text = await printed(...reader.from);
    return text === undefined ? { where: reader.where, direct: [], plainNamesDirect: false, problem: SYSTEM_PROXY_UNREAD } : reader.parse(text);
  }
  const elsewhere = await systemProxy();
  return elsewhere && { where: elsewhere.where, direct: [], plainNamesDirect: false, problem: SYSTEM_PROXY_ELSEWHERE };
}
