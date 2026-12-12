/**
 * Which tool calls get the network guard.
 *
 * The MCP server runs each tool call inside a guard scope (an
 * `AsyncLocalStorage`, like the call scope and the cost guard's counters),
 * and the places that open a browser context start a guard proxy only when
 * they find one. The CLI, the library and tests that drive a real browser
 * at 127.0.0.1 run outside a scope and are unchanged.
 */
import { AsyncLocalStorage } from "node:async_hooks";

import { loopbackBlocked, reachesThisMachine } from "../url-guard.js";
import { ignoredHostsNote, type NetGuardPolicy } from "./policy.js";
import { CLASS_TEXT, startGuardProxy, type BlockedRequest, type GuardProxy } from "./proxy.js";

export interface NetGuardScope {
  policy: NetGuardPolicy;
  /** Every request a guard proxy refused during the call, oldest first. */
  blocked: BlockedRequest[];
  /** Every guard proxy started during the call; `closeScope` closes them all. */
  proxies: GuardProxy[];
}

const storage = new AsyncLocalStorage<NetGuardScope>();

export function runWithNetGuard<T>(policy: NetGuardPolicy, fn: () => T): { scope: NetGuardScope; result: T } {
  const scope: NetGuardScope = { policy, blocked: [], proxies: [] };
  return { scope, result: storage.run(scope, fn) };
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
    onBlock: (b) => scope.blocked.push(b),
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

const byContext = new WeakMap<object, GuardProxy>();

/** Remember which guard proxy a browser context goes through. */
export function registerGuard(context: object, proxy: GuardProxy | undefined): void {
  if (proxy) byContext.set(context, proxy);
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
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const b of blocked) {
    if (seen.has(b.target)) continue;
    seen.add(b.target);
    const via = b.address && !b.target.includes(b.address) ? `, resolved to ${b.address}` : "";
    lines.push(`- ${b.target} (${CLASS_TEXT[b.cls]}${via})`);
  }
  const shown = lines.slice(0, MAX_LINES);
  if (lines.length > MAX_LINES) shown.push(`- and ${lines.length - MAX_LINES} more.`);
  // Under PIXELCHECK_BLOCK_LOOPBACK no allow setting lifts this machine's addresses.
  const thisMachineBlocked = loopbackBlocked();
  const fixed = (b: BlockedRequest): boolean => b.cls === "metadata" || (thisMachineBlocked && reachesThisMachine(b.cls));
  const anyLiftable = blocked.some((b) => !fixed(b));
  const anyThisMachine = thisMachineBlocked && blocked.some((b) => reachesThisMachine(b.cls));
  const ignored = ignoredHostsNote(ignoredHosts);
  return (
    `Network guard: the page tried to reach ${seen.size === 1 ? "an address" : `${seen.size} addresses`} ` +
    `PixelCheck does not open, and ${blocked.length === 1 ? "that request was" : "those requests were"} refused, ` +
    `so anything the page loads from there is missing above:\n${shown.join("\n")}` +
    (anyThisMachine ? "\nThis machine's addresses are refused because PIXELCHECK_BLOCK_LOOPBACK=1 is set in the server's environment." : "") +
    (anyLiftable
      ? "\nTo allow private hosts, set PIXELCHECK_ALLOW_HOSTS (host or host:port) or PIXELCHECK_ALLOW_PRIVATE=1 in the PixelCheck MCP server's environment and restart it; cloud metadata endpoints stay blocked."
      : "") +
    (anyLiftable && ignored ? `\n${ignored}` : "")
  );
}
