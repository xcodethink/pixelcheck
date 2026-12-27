/**
 * URL safety guard — blocks navigation to dangerous schemes and private networks.
 *
 * Used by MCP tool handlers to validate user-supplied URLs before passing them
 * to Playwright's page.goto(). This prevents SSRF attacks where a malicious MCP
 * client could direct the browser to internal network addresses or local files.
 * What kind of place a host is: net-guard/host-class.ts.
 */

import {
  classifyHost,
  isExplicitLoopback,
  isLocalhostName,
  loopbackBlocked,
  NAME_FOLLOWS_DNS,
  reachesThisMachine,
  type HostClass,
} from "./net-guard/host-class.js";
import { judgeHost } from "./net-guard/judge.js";
import { currentNetGuard } from "./net-guard/scope.js";
import { hostAllowed, ignoredHostsNote, isWritten, namesPort, policyFromEnv, type NetGuardPolicy } from "./net-guard/policy.js";
import { howToAllowInRun, wordedForRun } from "./net-guard/settings-text.js";

const ALLOWED_SCHEMES = new Set(["http:", "https:"]);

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

/**
 * How to get past a block, written for the AI client reading the error: it can
 * relay the setting to its user, or switch to a URL that needs none.
 */
const ALLOW_PRIVATE_HINT =
  "To allow it, set PIXELCHECK_ALLOW_PRIVATE=1 in the PixelCheck MCP server's environment, then restart the MCP client (or the server) so the setting takes effect; this allows every private network. Otherwise use a public URL for the page, such as a deployed preview.";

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
