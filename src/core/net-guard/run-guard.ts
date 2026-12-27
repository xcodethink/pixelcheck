/**
 * The network guard for runs: `pixelcheck run`, `explore`, `benchmark`, and
 * `runAudit` in a program that asks for it.
 *
 * An MCP tool call has one guard scope for the whole call. A run has one per
 * unit (a scenario with a persona, a benchmark task), so that a name's
 * addresses and the requests refused in one unit do not carry over to the
 * next. Inside an MCP call there is a scope already, and a run started there
 * uses it as it is.
 *
 * What differs from a tool call is who chose the addresses. A tool's `url`
 * comes from an AI client, so a private address needs a setting. A run opens
 * the addresses in the user's own config, scenario and command line, so those
 * are open, on their port ({@link writtenRules}), and everything else the
 * pages reach is judged as it is for a tool. A PIXELCHECK_ALLOW_HOSTS entry
 * with a port counts as such an address too.
 *
 * The guard cannot always be used. It forwards only through an http:// or a
 * socks5:// proxy, and a browser started behind it uses the proxy the system
 * is set to only with PIXELCHECK_USE_SYSTEM_PROXY=1. By default such a unit
 * runs without the guard, as every unit did before there was one, and the run
 * says so; `--guard` refuses to run instead.
 */
import { readEnvForFile } from "../private-env.js";
import type { NetworkGuardSummary } from "../types.js";
import {
  chainable,
  policyFromEnv,
  proxyUrl,
  UNREADABLE_PROXY_SCHEME,
  writtenRules,
  type HostRule,
  type NetGuardPolicy,
} from "./policy.js";
import { hostOf } from "./judge.js";
import { CLASS_TEXT, type BlockedRequest } from "./proxy.js";
import { guardRecordsLeftOut } from "./records.js";
import { closeScope, currentNetGuard, failedNotice, newNetGuardScope, placeOf, runInNetGuardScope, type NetGuardScope } from "./scope.js";
import { howToAllowInRun, wordedForRun } from "./settings-text.js";
import { loopbackBlocked, reachesThisMachine } from "./host-class.js";
import { systemProxy, systemRoute } from "./system-proxy.js";

/**
 * `auto`: guard every unit it can be used for, and say when it cannot.
 * `on`: refuse to run when it cannot be used. `off`: no guard.
 */
export type NetGuardMode = "auto" | "on" | "off";

/** `netGuard: "on"` (`--guard`), and the guard cannot be used. */
export class NetGuardUnavailableError extends Error {
  constructor(reason: string) {
    super(
      `The network guard cannot be used: ${reason}\n` +
        "Set the proxy to an http:// or socks5:// one, or run without --guard to go on without the network guard where it cannot be used.",
    );
    this.name = "NetGuardUnavailableError";
  }
}

/** Whose proxy a unit's browser uses. */
export interface GuardedPersona {
  id: string;
  /** The environment variable that holds the persona's proxy. */
  proxy_env?: string;
}

export interface GuardedUnit {
  persona: GuardedPersona;
  /** Every URL the user wrote for the unit; what is not an http(s) address is ignored. Asked for only when the unit gets a guard. */
  urls: () => readonly string[];
  /** What the report calls the unit. */
  scenarioId: string;
}

/**
 * How long a plain request may sit idle in a run. The guard's own limit, 30
 * seconds, suits a tool call; without a guard the browser waits minutes for
 * a slow endpoint, and so does a run.
 */
const RUN_IDLE_LIMIT_MS = 15 * 60_000;

/** An entry of the report's list of refused addresses. */
type BlockedAddress = NetworkGuardSummary["blocked"][number];

export class RunGuard {
  private guarded = 0;
  private unguarded = 0;
  private readonly allowed = new Set<string>();
  private readonly blocked: BlockedAddress[] = [];
  private notListed = 0;
  private readonly notes = new Set<string>();

  private constructor(
    private readonly mode: NetGuardMode,
    /** Why a unit whose persona has no proxy cannot be guarded. */
    private readonly unusable: string | undefined,
    /** What to say when the guard is on although the system names a proxy. */
    private readonly passedBy: string | undefined,
    /** A guard scope that was there before the run. */
    private readonly inherited: boolean,
  ) {}

  /**
   * Find out whether the guard can be used here. With `on`, throws
   * {@link NetGuardUnavailableError} when it cannot be for one of `personas`.
   */
  static async prepare(mode: NetGuardMode, personas: Iterable<GuardedPersona>): Promise<RunGuard> {
    if (currentNetGuard()) return new RunGuard(mode, undefined, undefined, true);
    if (mode === "off") return new RunGuard(mode, undefined, undefined, false);
    let unusable = environmentProxyProblem(policyFromEnv());
    let passedBy: string | undefined;
    const { upstream: proxies, useSystemProxy } = policyFromEnv();
    if (!unusable && !proxies.http && !proxies.https && useSystemProxy) {
      const route = await systemRoute();
      if (route?.problem) {
        unusable = `the proxy in ${route.where} ${route.problem}. To have both, set HTTPS_PROXY and HTTP_PROXY to the proxy in the environment.`;
      }
    } else if (!unusable && !proxies.http && !proxies.https) {
      const system = await systemProxy();
      if (system) {
        const both = system.address
          ? `To have both, set PIXELCHECK_USE_SYSTEM_PROXY=1, or HTTPS_PROXY=${system.address} and HTTP_PROXY=${system.address}, in the environment.`
          : "To have both, set HTTPS_PROXY and HTTP_PROXY to an http:// or socks5:// proxy in the environment.";
        if (mode === "auto") {
          unusable = `this machine reaches the network through the proxy in ${system.where}, which the guard would pass by. ${both}`;
        } else {
          passedBy = `The network guard connects directly, not through the proxy in ${system.where}. ${both}`;
        }
      }
    }
    if (mode === "on") {
      for (const persona of personas) {
        const problem = personaProxyProblem(persona);
        if (problem) throw new NetGuardUnavailableError(problem);
        if (unusable && !personaProxy(persona)) throw new NetGuardUnavailableError(unusable);
      }
    }
    return new RunGuard(mode, unusable, passedBy, false);
  }

  /** Run one unit's work behind a guard of its own, when it can have one, and note what the guard refused. */
  async run<T>(unit: GuardedUnit, fn: () => Promise<T>): Promise<T> {
    if (this.inherited) return fn();
    if (this.mode === "off") {
      this.unguarded++;
      return fn();
    }
    const problem = personaProxyProblem(unit.persona) ?? (personaProxy(unit.persona) ? undefined : this.unusable);
    if (problem) {
      this.unguarded++;
      this.notes.add(
        `Pages were opened without the network guard: ${problem} --guard stops the run instead, and --no-guard turns this message off.`,
      );
      return fn();
    }
    this.guarded++;
    if (this.passedBy) this.notes.add(this.passedBy);
    const env = policyFromEnv();
    const urls = unit.urls();
    for (const url of urls) {
      const shown = writtenAddress(url);
      if (shown) this.allowed.add(shown);
    }
    const policy: NetGuardPolicy = {
      ...env,
      written: [...writtenRules(urls), ...env.allowHosts.filter((r): r is Required<HostRule> => r.port !== undefined)],
      run: true,
      idleLimitMs: RUN_IDLE_LIMIT_MS,
    };
    const scope = newNetGuardScope(policy);
    try {
      return await runInNetGuardScope(scope, fn);
    } finally {
      await closeScope(scope);
      this.note(scope, unit);
    }
  }

  private note(scope: NetGuardScope, unit: GuardedUnit): void {
    const byPlace = new Map<string, BlockedAddress>();
    for (const b of scope.blocked) {
      const { key, shown } = placeOf(b.target);
      const seen = byPlace.get(key);
      if (seen) {
        seen.requests++;
        continue;
      }
      const entry = allowHostsEntry(b);
      byPlace.set(key, {
        address: shown,
        reason: reasonOf(b),
        ...(b.address && !shown.includes(b.address) ? { resolved_to: b.address } : {}),
        requests: 1,
        ...(entry ? { allow_hosts_entry: entry } : {}),
        scenario_id: unit.scenarioId,
        persona_id: unit.persona.id,
      });
    }
    this.blocked.push(...byPlace.values());
    this.notListed += guardRecordsLeftOut(scope.blocked);
    const failed = failedNotice(scope.failed);
    if (failed) for (const line of wordedForRun(failed).split("\n")) this.notes.add(line);
  }

  /** What the run records of its guard; undefined when it used one that was there before. */
  summary(): NetworkGuardSummary | undefined {
    if (this.inherited) return undefined;
    return {
      status: this.guarded === 0 ? "off" : this.unguarded === 0 ? "on" : "partial",
      ...(this.allowed.size > 0 ? { allowed: [...this.allowed] } : {}),
      blocked: [...this.blocked],
      ...(this.notListed > 0 ? { requests_not_listed: this.notListed } : {}),
      ...(this.notes.size > 0 ? { notes: [...this.notes] } : {}),
    };
  }
}

/** The persona's proxy, when its variable holds one. */
function personaProxy(persona: GuardedPersona): URL | undefined {
  return proxyUrl(persona.proxy_env ? readEnvForFile(persona.proxy_env) : undefined);
}

/** Why the guard cannot be used with the persona's proxy. An unreadable one fails when the browser is opened, as before. */
function personaProxyProblem(persona: GuardedPersona): string | undefined {
  const proxy = personaProxy(persona);
  if (!proxy || chainable(proxy)) return undefined;
  return `the proxy of persona ${persona.id} (${persona.proxy_env}) is a ${proxy.protocol}// proxy, and the guard can forward only through an http:// or a socks5:// one.`;
}

/** Why the guard cannot be used with the proxy variables as they are set. */
function environmentProxyProblem(policy: NetGuardPolicy): string | undefined {
  const { https, http } = policy.upstream;
  for (const up of [https, http]) {
    if (!up || chainable(up)) continue;
    if (up.protocol === UNREADABLE_PROXY_SCHEME) {
      return `${up.pathname} is set to something that is not a proxy address. Set it to an http:// or socks5:// proxy or leave it empty.`;
    }
    const names = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"].flatMap((n) => [n, n.toLowerCase()]);
    const name = names.find((n) => proxyUrl(process.env[n])?.href === up.href) ?? "HTTPS_PROXY";
    return `${name} names a ${up.protocol}// proxy, and the guard can forward only through an http:// or a socks5:// one.`;
  }
  return undefined;
}

/** A written URL as the report lists it: host and, when written, port. */
function writtenAddress(raw: string): string | undefined {
  return writtenRules([raw]).length > 0 ? new URL(raw).host : undefined;
}

/** Whether PIXELCHECK_BLOCK_LOOPBACK=1 refused it: no entry lifts that. */
function heldBySetting(b: BlockedRequest): boolean {
  return loopbackBlocked() && reachesThisMachine(b.cls);
}

function reasonOf(b: BlockedRequest): string {
  if (heldBySetting(b)) return `${CLASS_TEXT[b.cls]}, refused by PIXELCHECK_BLOCK_LOOPBACK=1`;
  return `${CLASS_TEXT[b.cls]}${b.rebound ? "; the name led to a public address earlier in the run" : ""}`;
}

/** The PIXELCHECK_ALLOW_HOSTS entry that would open a refused request in a run, if one would. */
function allowHostsEntry(b: BlockedRequest): string | undefined {
  if (b.cls === "metadata" || heldBySetting(b)) return undefined;
  let url: URL;
  try {
    url = new URL(/^[a-z]+:\/\//.test(b.target) ? b.target : `https://${b.target}`);
  } catch {
    return undefined;
  }
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  // An entry cannot name 0.0.0.0 or [::]; one for localhost opens them too.
  if (b.cls === "unspecified") return `localhost:${port}`;
  // A name does not open a link-local address; the address itself does.
  if (b.cls === "link-local" && b.address) return `${hostOf(b.address)}:${port}`;
  return url.hostname.length > 80 ? undefined : `${url.hostname}:${port}`;
}

/** Why one address was refused, and how to allow it, for the address check before a run. */
export function refusalText(b: BlockedRequest): string {
  const via = b.address && !b.target.includes(b.address) ? `, resolved to ${b.address}` : "";
  const entry = allowHostsEntry(b);
  return (
    `the network guard refused ${placeOf(b.target).shown} (${reasonOf(b)}${via}). ` +
    (entry ? howToAllowInRun(entry) : b.cls === "metadata" ? METADATA_LINE : "")
  ).trimEnd();
}

const MAX_LISTED = 20;
const METADATA_LINE = "Cloud metadata endpoints are never opened.";

/** The summary as lines for the terminal and the reports; empty when there is nothing to say. */
export function networkGuardLines(summary: NetworkGuardSummary | undefined): string[] {
  if (!summary) return [];
  const lines: string[] = [];
  const { blocked } = summary;
  if (blocked.length > 0) {
    lines.push(
      `The network guard refused requests the pages made to ${blocked.length === 1 ? "an address" : `${blocked.length} addresses`} ` +
        "PixelCheck does not open. They are not counted as problems of the page, but what it loads from there is missing:",
    );
    for (const b of blocked.slice(0, MAX_LISTED)) {
      lines.push(
        `${b.address} (${b.reason}${b.resolved_to ? `, resolved to ${b.resolved_to}` : ""}), ` +
          `${b.requests} ${b.requests === 1 ? "request" : "requests"}, in ${b.scenario_id} with ${b.persona_id}`,
      );
    }
    if (blocked.length > MAX_LISTED) lines.push(`and ${blocked.length - MAX_LISTED} more, listed in audit.json`);
    if (summary.requests_not_listed) lines.push(`${summary.requests_not_listed} more requests were refused and are counted, not listed.`);
    const entries = [...new Set(blocked.flatMap((b) => b.allow_hosts_entry ?? []))];
    if (entries.length > 0) lines.push(howToAllowInRun(entries.slice(0, MAX_LISTED).join(",")));
    if (blocked.some((b) => b.reason === CLASS_TEXT.metadata)) lines.push(METADATA_LINE);
  }
  lines.push(...(summary.notes ?? []));
  return lines;
}
