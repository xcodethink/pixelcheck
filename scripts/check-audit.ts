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
 * Three trees. By default the gate audits the repository's own tree, which
 * `package-lock.json` pins, and the optional component's, which
 * `agent-component/package-lock.json` pins and `pixelcheck install agent`
 * installs exactly. The repository's lockfile is not published: a
 * user's `npm install pixelcheck` resolves every version range again and can
 * get versions the lockfile never had. `--installed-tree <dir>` audits a
 * directory where the packed tarball was installed (the dogfood workflow does
 * this), so the gate also sees what users actually get. The repository's tree
 * and the installed one each have their own exception list, which must match
 * there; the other list still applies when it matches, because an accepted
 * advisory is accepted for the package, not for one way of looking at it.
 *
 * Each exception is recorded in SECURITY.md with what it reaches and what
 * removes it.
 *
 * Exits 0 (clean, or only excepted findings) / 1 (anything else, including a
 * report it cannot read).
 */

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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
  // Empty. zod 3 (GHSA-mrhx-c7xc-m3w5) was the last entry; it cleared with the
  // move to zod 4. Add an entry here and to SECURITY.md together.
];

/**
 * Exceptions for the tree a fresh `npm install pixelcheck` produces, checked
 * with `--installed-tree`. Only advisories at or above the gate are listed;
 * low ones pass anyway.
 */
export const INSTALLED_TREE_EXCEPTIONS: readonly AuditException[] = [
  // Empty. undici 5 was the last entry: it came with Stagehand, which a fresh
  // install no longer brings. Add an entry here and to SECURITY.md together.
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
 *
 * `exceptions` must each match something in the report. `alsoAccepted` are
 * applied the same way when they match, but a miss is not a failure: they
 * belong to the other tree (see the header). Both lists expire.
 */
export function evaluate(
  report: unknown,
  exceptions: readonly AuditException[],
  today: string,
  alsoAccepted: readonly AuditException[] = [],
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

  for (const e of [...exceptions, ...alsoAccepted]) {
    if (today > e.expires) {
      failures.push(
        `exception for ${e.advisory} in ${e.package} expired on ${e.expires}. ` +
          `Fix the dependency, or renew the exception in scripts/check-audit.ts and SECURITY.md with a reason.`,
      );
    }
  }
  const active = [...exceptions, ...alsoAccepted].filter((e) => today <= e.expires);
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

  for (const e of exceptions) {
    if (today <= e.expires && !used.has(e)) {
      failures.push(
        `exception for ${e.advisory} in ${e.package} matches nothing in this audit. ` +
          `Remove it from scripts/check-audit.ts and SECURITY.md.`,
      );
    }
  }

  return { ok: failures.length === 0, failures, excepted };
}

function runAudit(cwd: string): unknown {
  const r = spawnSync("npm", ["audit", "--omit=dev", "--json"], {
    cwd,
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

/** `--installed-tree <dir>` selects the installed-tree audit; nothing else is accepted. */
export function parseArgs(argv: readonly string[]): { installedTree?: string } | { error: string } {
  if (argv.length === 0) return {};
  if (argv[0] === "--installed-tree" && argv.length === 2 && argv[1] !== "") return { installedTree: argv[1] };
  return { error: `usage: check-audit.ts [--installed-tree <dir>] (got: ${argv.join(" ")})` };
}

interface AuditedTree {
  label: string;
  cwd: string;
  /** Must each match something in this tree. */
  exceptions: readonly AuditException[];
  /** Apply when they match. */
  alsoAccepted: readonly AuditException[];
}

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** The trees one run audits. */
export function treesToAudit(args: { installedTree?: string }): AuditedTree[] {
  if (args.installedTree) {
    return [
      {
        label: `installed tree at ${args.installedTree}`,
        cwd: args.installedTree,
        exceptions: INSTALLED_TREE_EXCEPTIONS,
        alsoAccepted: EXCEPTIONS,
      },
    ];
  }
  return [
    { label: "repository lockfile", cwd: REPO_ROOT, exceptions: EXCEPTIONS, alsoAccepted: INSTALLED_TREE_EXCEPTIONS },
    {
      label: "component lockfile",
      cwd: join(REPO_ROOT, "agent-component"),
      exceptions: [],
      alsoAccepted: [...EXCEPTIONS, ...INSTALLED_TREE_EXCEPTIONS],
    },
  ];
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if ("error" in args) {
    process.stderr.write(`ERROR: ${args.error}\n`);
    process.exit(1);
  }
  const today = new Date().toISOString().slice(0, 10);
  const inActions = process.env.GITHUB_ACTIONS === "true";
  let failed = false;

  for (const { label, cwd, exceptions, alsoAccepted } of treesToAudit(args)) {
    const result = evaluate(runAudit(cwd), exceptions, today, alsoAccepted);
    for (const line of result.excepted) {
      process.stdout.write(inActions ? `::warning title=Accepted advisory::${line}\n` : `accepted: ${line}\n`);
    }
    if (!result.ok) {
      failed = true;
      process.stderr.write(`ERROR: dependency audit failed (npm audit --omit=dev, moderate and above, ${label}).\n`);
      for (const line of result.failures) {
        process.stderr.write(inActions ? `::error::${line}\n` : `  ${line}\n`);
      }
      continue;
    }
    process.stdout.write(
      `dependency audit (${label}): ok${result.excepted.length ? ` (${result.excepted.length} accepted, listed above)` : ""}\n`,
    );
  }
  if (failed) process.exit(1);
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
