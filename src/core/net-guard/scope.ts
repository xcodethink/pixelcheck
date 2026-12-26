/**
 * Which tool calls get the network guard.
 *
 * The MCP server runs each tool call inside a guard scope (an
 * `AsyncLocalStorage`, like the call scope and the cost guard's counters),
 * and the places that open a browser context start a guard proxy only when
 * they find one. The CLI, the library and tests that drive a real browser
 * at 127.0.0.1 run outside a scope and are unchanged.
 *
 * A browser that stays open between calls has a scope of its own, which
 * lives as long as the browser does ({@link newNetGuardScope}). What such a
 * call does with the browser runs inside that scope
 * ({@link runInNetGuardScope}), and the requests refused meanwhile are also
 * recorded in the call's own ({@link recordAlsoIn}), whose lists start
 * empty, so its reply names these and no older ones.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { BrowserContext } from "playwright";

import type { SiteScope } from "../session/site-scope.js";
import { loopbackBlocked, NAME_FOLLOWS_DNS, reachesThisMachine } from "../url-guard.js";
import { ignoredHostsNote, type NetGuardPolicy } from "./policy.js";
import {
  CLASS_TEXT,
  FETCHED_BY_NAME_FIX,
  fetchedByName,
  REFUSED_BY_NAME_FIX,
  refusedByName,
  refusedTunnel,
  startGuardProxy,
  UNREADABLE_UPSTREAM,
  UNREADABLE_UPSTREAM_FIX,
  UNRESOLVED_HERE,
  UNRESOLVED_HERE_FIX,
  UNSUPPORTED_UPSTREAM,
  UPSTREAM_RESOLVES_HINT,
  type BlockedRequest,
  type FailedRequest,
  type GuardProxy,
} from "./proxy.js";
import { HostLookups } from "./lookups.js";
import { watchRequests } from "./seen-requests.js";
import { addGuardRecord, guardRecordKinds, guardRecordSince, guardRecordsLeftOut, newGuardRecords } from "./records.js";

export interface NetGuardScope {
  policy: NetGuardPolicy;
  /**
   * The requests a guard proxy refused during the call, oldest first: the
   * first 50, and the rest only counted (records.ts).
   */
  blocked: BlockedRequest[];
  /** The requests the upstream proxy could not carry during the call, oldest first, within the same limits. */
  failed: FailedRequest[];
  /** Every guard proxy started during the call; `closeScope` closes them all. */
  proxies: GuardProxy[];
  /**
   * Names that led to a public address during the call. Every guard proxy
   * the call starts shares it, so a name that turns to a private address
   * partway through the call is refused in each of its browser contexts.
   */
  publicNames: Set<string>;
  /** Hosts the user wrote for a run that led to this machine during it (proxy.ts). */
  localNames: Set<string>;
  /** The call's name lookups, shared by the check of a tool's URL and every guard proxy (lookups.ts). */
  lookups: HostLookups;
  /** The only sites its pages may go to: a browser session's `sites`. */
  sites?: SiteScope;
  /** A person has the lasting scope's browser: of each tab only its last navigation counts (navigation.ts). */
  withPerson?: boolean;
  /** The call that is using a lasting scope's browser now: it gets every record too. */
  alsoIn?: NetGuardScope;
}

const storage = new AsyncLocalStorage<NetGuardScope>();

/** A scope with nothing in it yet. Whoever makes it closes it ({@link closeScope}). */
export function newNetGuardScope(policy: NetGuardPolicy): NetGuardScope {
  // Findable: a navigation looks up its own record in them (navigation.ts).
  return {
    policy,
    blocked: newGuardRecords<BlockedRequest>(true, blockedKind),
    failed: newGuardRecords<FailedRequest>(true),
    proxies: [],
    publicNames: new Set(),
    localNames: new Set(),
    lookups: new HostLookups(),
  };
}

export function runWithNetGuard<T>(policy: NetGuardPolicy, fn: () => T): { scope: NetGuardScope; result: T } {
  const scope = newNetGuardScope(policy);
  return { scope, result: storage.run(scope, fn) };
}

/** Run `fn` with `scope`, made earlier, as the current guard. */
export function runInNetGuardScope<T>(scope: NetGuardScope, fn: () => T): T {
  return storage.run(scope, fn);
}

/**
 * Record what a lasting `scope` refuses from now on in `call` as well, in
 * place of the call before it. Returns a function that ends it.
 */
export function recordAlsoIn(scope: NetGuardScope, call: NetGuardScope): () => void {
  scope.alsoIn = call;
  return () => {
    if (scope.alsoIn === call) scope.alsoIn = undefined;
  };
}

export function currentNetGuard(): NetGuardScope | undefined {
  return storage.getStore();
}

/**
 * Start a guard proxy for one browser context when the current call has a
 * guard; undefined outside a guard scope. `upstream` is a persona's proxy,
 * used in place of the environment's.
 */
export async function startScopedGuardProxy(upstream?: URL): Promise<GuardProxy | undefined> {
  const scope = currentNetGuard();
  if (!scope) return undefined;
  const proxy = await startGuardProxy({
    policy: scope.policy,
    ...(upstream ? { upstream } : {}),
    publicNames: scope.publicNames,
    localNames: scope.localNames,
    lookups: scope.lookups,
    onBlock: (b) => {
      addGuardRecord(scope.blocked, b);
      if (scope.alsoIn) addGuardRecord(scope.alsoIn.blocked, b);
    },
    onFail: (f) => {
      addGuardRecord(scope.failed, f);
      if (scope.alsoIn) addGuardRecord(scope.alsoIn.failed, f);
    },
  });
  scope.proxies.push(proxy);
  return proxy;
}

/**
 * Close every guard proxy the call started. The server calls this when the
 * call ends, so a proxy is never left listening, whichever path the call
 * took; the places that open a context also close theirs earlier.
 */
export async function closeScope(scope: NetGuardScope): Promise<void> {
  await Promise.all(scope.proxies.map((p) => p.close()));
}

/**
 * The refusal of a request to `url` during `scope`, if there was one: what
 * the browser then reports about that address (a failed request, a 403, a
 * console error) is the guard's doing, not the page's.
 */
export function refusedBy(scope: NetGuardScope, url: string): BlockedRequest | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  // Plain http is recorded with its path, a tunnel (https, wss, ws) as host:port.
  const secure = parsed.protocol === "https:" || parsed.protocol === "wss:";
  const target =
    parsed.protocol === "http:" ? `${parsed.origin}${parsed.pathname}` : `${parsed.hostname}:${parsed.port || (secure ? "443" : "80")}`;
  return guardRecordSince(scope.blocked, { index: 0, seq: 0 }, target);
}

const byContext = new WeakMap<object, GuardProxy>();

/** Remember which guard proxy a browser context goes through; a run's is told of the context's requests from now on. */
export function registerGuard(context: object, proxy: GuardProxy | undefined): void {
  if (!proxy) return;
  byContext.set(context, proxy);
  if (proxy.seen) watchRequests(context as BrowserContext, proxy.seen);
}

/**
 * Start a new chain on the guard of `page`'s context, before a
 * navigation the caller asked for (an `act` goto step, a scenario's visit,
 * an explore run's start). Does nothing for a context without a guard.
 */
export function beginChainFor(page: { context?: () => object }, url: string): void {
  if (typeof page.context !== "function") return;
  byContext.get(page.context())?.beginChain(url);
}

const MAX_LINES = 10;
const MAX_HOST_CHARS = 60;

/**
 * Where a refused request went, as the notice shows it: scheme, host and
 * port, never the path or query, which the page chose. The notice sits
 * outside the fence that marks page text, so a page must not be able to
 * write into it; a host can be the page's choice too, so a long one is cut.
 */
export function placeOf(target: string): { key: string; shown: string } {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    try {
      const u = new URL(target);
      const port = u.port ? `:${u.port}` : "";
      return { key: `${u.protocol}//${u.host}`, shown: `${u.protocol}//${clipHost(u.hostname)}${port}` };
    } catch {
      const place = target.split(/[/?#]/, 3).slice(0, 3).join("/");
      return { key: place, shown: clipHost(place) };
    }
  }
  // A tunnel's host:port.
  const m = /^(.*):(\d+)$/.exec(target);
  return { key: target, shown: m ? `${clipHost(m[1]!)}:${m[2]}` : clipHost(target) };
}

/** Only the host is cut, so the port stays readable. */
function clipHost(host: string): string {
  return host.length > MAX_HOST_CHARS ? `${host.slice(0, MAX_HOST_CHARS - 1)}…` : host;
}

function plural(n: number, word: string): string {
  return n === 1 ? word : `${word}s`;
}

/** What the notice's advice turns on in a refused request: its class, and whether its name led to a public address earlier in the call. */
interface RefusedKind {
  cls: BlockedRequest["cls"];
  rebound: boolean;
}

/**
 * A refused request's kind as the list of refused requests remembers it for
 * every request it counts, kept or not (records.ts), so advice that depends
 * on it covers the requests past the first ones too.
 */
function blockedKind(b: BlockedRequest): string {
  return b.rebound ? `${b.cls} rebound` : b.cls;
}

function kindParts(kind: string): RefusedKind {
  const [cls, rebound] = kind.split(" ");
  return { cls: cls as BlockedRequest["cls"], rebound: rebound === "rebound" };
}

/**
 * The reply's notice for requests the guard refused, or undefined when there
 * were none. `ignoredHosts` are PIXELCHECK_ALLOW_HOSTS entries that could
 * not be read; they are named, since one of them may have been meant to
 * allow a refused host. Under PIXELCHECK_BLOCK_LOOPBACK=1 the notice says
 * that setting refused this machine's addresses, and suggests the allow
 * settings only for other refused hosts, since they cannot lift it.
 */
export function blockedNotice(blocked: readonly BlockedRequest[], ignoredHosts: readonly string[] = []): string | undefined {
  if (blocked.length === 0) return undefined;
  // Past its first records the list only counts them (records.ts): the
  // notice names where the kept ones went and says how many more there were.
  const leftOut = guardRecordsLeftOut(blocked);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const b of blocked) {
    // Counted by the full place, so two places that look alike once cut
    // stay two lines.
    const { key, shown } = placeOf(b.target);
    if (seen.has(key)) continue;
    seen.add(key);
    // Named unless the line already shows it: a long host may hold it past the cut.
    const via = b.address && !shown.includes(b.address) ? `, resolved to ${b.address}` : "";
    const rebound = b.rebound ? "; the name led to a public address earlier in this call" : "";
    lines.push(`- ${shown} (${CLASS_TEXT[b.cls]}${via}${rebound})`);
  }
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) shown.push(`- and ${lines.length - MAX_LINES} more.`);
  if (leftOut > 0) shown.push(`- and ${leftOut} more ${plural(leftOut, "request")} after the first ${blocked.length}, counted but not listed.`);
  const places = seen.size === 1 ? (leftOut > 0 ? "at least one address" : "an address") : `${leftOut > 0 ? "at least " : ""}${seen.size} addresses`;
  // Under PIXELCHECK_BLOCK_LOOPBACK no allow setting lifts this machine's
  // addresses. Otherwise this machine is not a private network to open: its
  // servers open to the page the tool opened, and a sign-in callback needs
  // its port named. Link-local addresses open only by an entry naming them.
  const thisMachineBlocked = loopbackBlocked();
  // Every kind of request the call refused, also among those counted but not kept.
  const refused = [...guardRecordKinds(blocked, blockedKind)].map(kindParts);
  const anyThisMachine = refused.some((k) => reachesThisMachine(k.cls));
  const anyLocal = !thisMachineBlocked && anyThisMachine;
  // A name refused at an address an entry names has its own advice below:
  // the entry is there, and the advice for other refusals would not lift it.
  const anyRebound = refused.some((k) => k.rebound);
  const anyLinkLocal = refused.some((k) => k.cls === "link-local" && !k.rebound);
  const anyPrivate = refused.some((k) => (k.cls === "private" || k.cls === "shared") && !k.rebound);
  const ignored = ignoredHostsNote(ignoredHosts);
  return (
    `Network guard: the page tried to reach ${places} ` +
    `PixelCheck does not open, and ${blocked.length + leftOut === 1 ? "that request was" : "those requests were"} refused, ` +
    `so anything the page loads from there is missing above:\n${shown.join("\n")}` +
    (thisMachineBlocked && anyThisMachine
      ? "\nThis machine's addresses are refused because PIXELCHECK_BLOCK_LOOPBACK=1 is set in the server's environment."
      : "") +
    (anyLocal
      ? "\nThis machine's servers answer the page the tool opened and other pages on this machine, not pages from elsewhere. " +
        "If a sign-in on another site sends the browser back to a second local port, add that port to PIXELCHECK_ALLOW_HOSTS, such as localhost:8080, and restart the server."
      : "") +
    (anyPrivate
      ? "\nTo allow private hosts, set PIXELCHECK_ALLOW_HOSTS (host or host:port) or PIXELCHECK_ALLOW_PRIVATE=1 in the PixelCheck MCP server's environment and restart it; cloud metadata endpoints stay blocked. " +
        NAME_FOLLOWS_DNS
      : "") +
    (anyLinkLocal
      ? "\nA link-local address opens only when PIXELCHECK_ALLOW_HOSTS names the address itself; PIXELCHECK_ALLOW_PRIVATE does not open it, since clouds run internal services there."
      : "") +
    (anyRebound ? `\n${reboundNote(refused, anyPrivate)}` : "") +
    ((anyLocal || anyPrivate || anyLinkLocal || anyRebound) && ignored ? `\n${ignored}` : "")
  );
}

/**
 * Why a name was refused at a private address PIXELCHECK_ALLOW_HOSTS names,
 * and how to reach it. `followsDnsSaid`: the advice for private hosts above
 * already says what an entry for a name allows.
 */
function reboundNote(refused: readonly RefusedKind[], followsDnsSaid: boolean): string {
  const parts = [
    "A name that led to a public address earlier in this call, and then to a private address that PIXELCHECK_ALLOW_HOSTS names, is refused: " +
      "a site can point its own name at a machine on your network partway through a call (DNS rebinding), and its page could then read that machine as its own.",
  ];
  if (refused.some((k) => k.rebound && k.cls !== "link-local")) {
    parts.push(
      "To reach that address by this name, add the name itself to PIXELCHECK_ALLOW_HOSTS (host or host:port) in the PixelCheck MCP server's environment and restart it, or open the address directly.",
    );
    if (!followsDnsSaid) parts.push(NAME_FOLLOWS_DNS);
  }
  if (refused.some((k) => k.rebound && k.cls === "link-local")) {
    parts.push("A link-local address opens only by the address itself, so open it directly.");
  }
  return parts.join(" ");
}

/**
 * The reply's notice for requests the upstream proxy could not carry, or
 * undefined when there were none. It names the proxy and where it was set,
 * so the reply does not leave the page's address to blame. Requests that
 * failed the same way through the same proxy share one paragraph.
 */
export function failedNotice(failed: readonly FailedRequest[]): string | undefined {
  if (failed.length === 0) return undefined;
  const groups = new Map<string, { entry: FailedRequest; seen: Set<string>; places: string[] }>();
  for (const f of failed) {
    const key = `${f.from} ${f.via} ${f.reason}`;
    const group = groups.get(key) ?? { entry: f, seen: new Set<string>(), places: [] };
    // The same place, cut the same way as in the guard's own notice.
    const place = placeOf(f.target);
    if (!group.seen.has(place.key)) {
      group.seen.add(place.key);
      group.places.push(place.shown);
    }
    groups.set(key, group);
  }
  const paragraphs: string[] = [];
  for (const { entry, places } of groups.values()) {
    const setBy =
      entry.from === "persona"
        ? "the persona's proxy"
        : "set by HTTPS_PROXY, HTTP_PROXY or ALL_PROXY in the PixelCheck MCP server's environment";
    const shown = places.slice(0, MAX_LINES).map((p) => `- ${p}`);
    if (places.length > MAX_LINES) shown.push(`- and ${places.length - MAX_LINES} more.`);
    const fix =
      entry.reason === UNSUPPORTED_UPSTREAM
        ? entry.from === "persona"
          ? "Give the persona an http:// proxy, or none."
          : "Set those to an http:// proxy, or name hosts to reach directly in NO_PROXY, and restart the server."
        : entry.reason === UNREADABLE_UPSTREAM
          ? UNREADABLE_UPSTREAM_FIX
          : entry.reason === UNRESOLVED_HERE
          ? UNRESOLVED_HERE_FIX
          : fetchedByName(entry.reason)
          ? FETCHED_BY_NAME_FIX
          : refusedByName(entry.reason)
          ? REFUSED_BY_NAME_FIX
          : refusedTunnel(entry.reason)
            ? `The network guard opens a tunnel to the address it checked, and this proxy may allow tunnels only to names or to port 443. ${UPSTREAM_RESOLVES_HINT}`
            : "Check that the proxy is running and reachable from this machine, then retry.";
    paragraphs.push(
      `Network guard: requests to other machines go through the proxy ${entry.via} (${setBy}), ` +
        `and it ${entry.reason}, so ${places.length === 1 ? "this address was" : "these addresses were"} not reached:\n` +
        `${shown.join("\n")}\n${fix} Pages on this machine do not go through it.`,
    );
  }
  // As in the guard's own notice: the records past the first ones are only counted.
  const leftOut = guardRecordsLeftOut(failed);
  if (leftOut > 0) {
    paragraphs.push(
      `Network guard: ${leftOut} more ${plural(leftOut, "request")} after the first ${failed.length} ` +
        `did not get through the proxy; ${leftOut === 1 ? "it is" : "they are"} counted but not listed.`,
    );
  }
  return paragraphs.join("\n");
}
