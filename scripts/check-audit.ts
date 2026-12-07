#!/usr/bin/env tsx
/**
 * Dependency audit gate: `npm audit --omit=dev` at moderate and above, with a
 * short list of named, dated exceptions.
 *
 * Why not plain `npm audit --audit-level=moderate`: npm cannot accept a single
 * advisory. The gate is all or nothing, so one advisory with no fix reachable
 * from this release blocks every pull request, including one that fixes
 * something more serious. That happened with zod 3 (GHSA-mrhx-c7xc-m3w5,
 * fixed only in zod 4), which held back a URL guard bypass fix.
 *
 * What an exception may do, and what it may not:
 *   - It names one advisory (GHSA id) in one package. The same advisory
 *     reported against a different package is not covered.
 *   - It has an expiry date. From the next day the gate fails again and says
 *     the exception lapsed, so renewing it is a visible change, not a default.
 *   - A package flagged only because it depends on an excepted package passes.
 *     A package flagged for any other reason still fails.
 *   - An exception that no longer matches anything fails the gate, so the pull
 *     request that removes the vulnerable version also removes the exception.
 *   - Excepted findings are printed on every run (as warnings in GitHub
 *     Actions), so an accepted risk stays in sight.
 *
 * Each exception is recorded in SECURITY.md with what it reaches and what
 * removes it.
 *
 * Exits 0 (clean, or only excepted findings) / 1 (anything else, including a
 * report it cannot read).
 */

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export interface AuditException {
  /** GitHub advisory id, e.g. GHSA-xxxx-xxxx-xxxx. */
  advisory: string;
  /** The package npm reports the advisory against. */
  package: string;
  /** Last day the exception applies, inclusive, as a UTC date (YYYY-MM-DD). */
  expires: string;
  /** Why it is accepted and what removes it. Printed on every run. */
  reason: string;
}

export const EXCEPTIONS: readonly AuditException[] = [
  {
    advisory: "GHSA-mrhx-c7xc-m3w5",
    package: "zod",
    expires: "2027-01-31",
    reason:
      "fixed only in zod >= 4.6.6; moving to zod 4 changes the published result schemas, so it ships as its own release (SECURITY.md)",
  },
];

const SEVERITIES = ["info", "low", "moderate", "high", "critical"] as const;
const GATED = new Set<string>(["moderate", "high", "critical"]);

interface Advisory {
  url?: unknown;
  severity?: unknown;
  title?: unknown;
}

interface Vulnerability {
  via?: unknown;
}

export interface GateResult {
  ok: boolean;
  /** Why the gate fails. Empty when ok. */
  failures: string[];
  /** Findings that pass only because of an exception. */
  excepted: string[];
}

const GHSA = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i;

function advisoryId(a: Advisory): string | undefined {
  const m = typeof a.url === "string" ? GHSA.exec(a.url) : null;
  return m ? m[0].toUpperCase() : undefined;
}

function severityOf(a: Advisory): string {
  const s = typeof a.severity === "string" ? a.severity : "";
  // An unrecognised severity is treated as gated: failing closed costs a look,
  // failing open could wave through something serious.
  return (SEVERITIES as readonly string[]).includes(s) ? s : `unrecognised (${String(a.severity)})`;
}

function isGated(severity: string): boolean {
  return GATED.has(severity) || !(SEVERITIES as readonly string[]).includes(severity);
}

/**
 * Decide the gate from an `npm audit --json` report (report version 2).
 * `today` is a UTC date, YYYY-MM-DD.
 */
export function evaluate(
  report: unknown,
  exceptions: readonly AuditException[],
  today: string,
): GateResult {
  const failures: string[] = [];
  const excepted: string[] = [];

  const vulns =
    report !== null && typeof report === "object"
      ? (report as { vulnerabilities?: unknown }).vulnerabilities
      : undefined;
  if (vulns === null || typeof vulns !== "object" || Array.isArray(vulns)) {
    const err =
      report !== null && typeof report === "object" && "error" in report
        ? ` npm reported: ${JSON.stringify((report as { error: unknown }).error)}`
        : "";
    return {
      ok: false,
      failures: [`could not read the npm audit report (no "vulnerabilities" object).${err}`],
      excepted,
    };
  }
  const entries = Object.entries(vulns as Record<string, Vulnerability>);

  for (const e of exceptions) {
    if (today > e.expires) {
      failures.push(
        `exception for ${e.advisory} in ${e.package} expired on ${e.expires}. ` +
          `Fix the dependency, or renew the exception in scripts/check-audit.ts and SECURITY.md with a reason.`,
      );
    }
  }
  const active = exceptions.filter((e) => today <= e.expires);
  const used = new Set<AuditException>();

  // Packages with a gated advisory of their own that no exception covers.
  const live = new Map<string, string>();
  // Packages whose only gated findings are excepted.
  const coveredOnly = new Set<string>();

  for (const [name, v] of entries) {
    const via = Array.isArray(v.via) ? v.via : [];
    for (const item of via) {
      if (item === null || typeof item !== "object") continue;
      const adv = item as Advisory;
      const id = advisoryId(adv);
      const sev = severityOf(adv);
      const ex = id
        ? active.find((e) => e.advisory.toUpperCase() === id && e.package === name)
        : undefined;
      if (ex) {
        used.add(ex);
        coveredOnly.add(name);
        excepted.push(`${name}: ${id} (${sev}), accepted until ${ex.expires}: ${ex.reason}`);
        continue;
      }
      if (isGated(sev)) {
        const label = id ?? (typeof adv.title === "string" ? adv.title : "advisory without an id");
        if (!live.has(name)) live.set(name, `${label} (${sev})`);
      }
    }
  }

  // Propagate through dependency chains: a package flagged via another
  // package is live if that package is live. A chain naming a package missing
  // from the report cannot be judged, so it counts as live.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, v] of entries) {
      if (live.has(name)) continue;
      const via = Array.isArray(v.via) ? v.via : [];
      for (const item of via) {
        if (typeof item !== "string") continue;
        const known = entries.some(([n]) => n === item);
        if (!known || live.has(item)) {
          live.set(name, known ? `through ${item}` : `through ${item}, which the report does not list`);
          changed = true;
          break;
        }
      }
    }
  }

  for (const [name, why] of live) failures.push(`${name}: ${why}`);

  for (const [name, v] of entries) {
    if (live.has(name) || coveredOnly.has(name)) continue;
    const via = Array.isArray(v.via) ? v.via : [];
    const through = via.filter((x): x is string => typeof x === "string");
    if (through.length > 0) excepted.push(`${name}: only through ${through.join(", ")}`);
  }

  for (const e of active) {
    if (!used.has(e)) {
      failures.push(
        `exception for ${e.advisory} in ${e.package} matches nothing in this audit. ` +
          `Remove it from scripts/check-audit.ts and SECURITY.md.`,
      );
    }
  }

  return { ok: failures.length === 0, failures, excepted };
}

function runAudit(): unknown {
  const r = spawnSync("npm", ["audit", "--omit=dev", "--json"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    // npm is a .cmd shim on Windows, which Node only spawns through a shell.
    shell: process.platform === "win32",
  });
  // npm audit exits non-zero whenever it finds anything; the report decides.
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { error: { summary: `npm audit printed no JSON (exit ${r.status}): ${r.stderr.trim()}` } };
  }
}

function main(): void {
  const today = new Date().toISOString().slice(0, 10);
  const result = evaluate(runAudit(), EXCEPTIONS, today);
  const inActions = process.env.GITHUB_ACTIONS === "true";

  for (const line of result.excepted) {
    process.stdout.write(inActions ? `::warning title=Accepted advisory::${line}\n` : `accepted: ${line}\n`);
  }
  if (!result.ok) {
    process.stderr.write("ERROR: dependency audit failed (npm audit --omit=dev, moderate and above).\n");
    for (const line of result.failures) {
      process.stderr.write(inActions ? `::error::${line}\n` : `  ${line}\n`);
    }
    process.exit(1);
  }
  process.stdout.write(
    `dependency audit: ok${result.excepted.length ? ` (${result.excepted.length} accepted, listed above)` : ""}\n`,
  );
}

/**
 * Whether the module at `moduleUrl` is the script Node was asked to run.
 * Comparing against `file://${argv[1]}` by hand fails on Windows
 * (`C:\...` against `file:///C:/...`), for any path that needs
 * percent-encoding, and under a symlink (Node names the main module by its
 * real path), and the gate then exited 0 without auditing.
 */
export function isEntryPoint(moduleUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined) return false;
  if (moduleUrl === pathToFileURL(argv1).href) return true;
  try {
    return moduleUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
