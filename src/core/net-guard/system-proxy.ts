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
 */
import { execFile } from "node:child_process";

export interface SystemProxy {
  /** Where it is set, as a message names it. */
  where: string;
  /** Its address, when it is one plain http proxy that HTTPS_PROXY can name. */
  address?: string;
}

const READ_LIMIT_MS = 2_000;

function output(file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: READ_LIMIT_MS, windowsHide: true, encoding: "utf8" }, (err, stdout) => resolve(err ? "" : stdout));
  });
}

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
  if (process.platform === "darwin") return parseScutil(await output("/usr/sbin/scutil", ["--proxy"]));
  if (process.platform === "win32") {
    return parseWindowsProxy(
      await output("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"]),
    );
  }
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
