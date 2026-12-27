import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  evaluate,
  EXCEPTIONS,
  INSTALLED_TREE_EXCEPTIONS,
  parseArgs,
  treesToAudit,
  type AuditException,
} from "../scripts/check-audit.js";
import { isEntryPoint } from "../src/core/entry-point.js";
import { readFileSync } from "node:fs";
import { parse } from "yaml";

/**
 * The dependency audit gate, decided from `npm audit --json` reports.
 *
 * The gate replaced a plain `npm audit --audit-level=moderate`, which cannot
 * accept a single advisory. An exception mechanism is a hole by design, so
 * what is pinned here is mostly what it must NOT let through: other
 * advisories, the same advisory in another package, a package with a second
 * reason to be flagged, an exception past its date, an exception left behind
 * after the fix, and a report the gate cannot read.
 */

const REPO_ROOT = resolve(import.meta.dirname, "..");

const ZOD: AuditException = {
  advisory: "GHSA-mrhx-c7xc-m3w5",
  package: "zod",
  expires: "2027-01-31",
  reason: "test",
};

function advisory(id: string, severity: string, title = "t") {
  return { source: 1, name: "x", title, url: `https://github.com/advisories/${id}`, severity, range: "<9" };
}

/** The shape of the production tree when the gate was written: one root cause, two dependants. */
function zodChain(extra: Record<string, unknown> = {}) {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      zod: { name: "zod", severity: "high", via: [advisory("GHSA-mrhx-c7xc-m3w5", "high")] },
      openai: { name: "openai", severity: "high", via: ["zod"] },
      "@browserbasehq/stagehand": { name: "@browserbasehq/stagehand", severity: "high", via: ["openai"] },
      ...extra,
    },
  };
}

describe("passes", () => {
  it("a clean report", () => {
    const r = evaluate({ auditReportVersion: 2, vulnerabilities: {} }, [], "2026-12-07");
    expect(r).toEqual({ ok: true, failures: [], excepted: [] });
  });

  it("the excepted advisory and the packages flagged only because they depend on it", () => {
    const r = evaluate(zodChain(), [ZOD], "2026-12-07");
    expect(r.failures).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.excepted).toHaveLength(3);
    expect(r.excepted.join("\n")).toMatch(/zod: GHSA-MRHX-C7XC-M3W5 \(high\), accepted until 2027-01-31/);
    expect(r.excepted.join("\n")).toMatch(/openai: only through zod/);
  });

  it("on the expiry date itself", () => {
    expect(evaluate(zodChain(), [ZOD], "2027-01-31").ok).toBe(true);
  });

  it("a low advisory, which is below the gate", () => {
    const r = evaluate(zodChain({ foo: { via: [advisory("GHSA-aaaa-bbbb-cccc", "low")] } }), [ZOD], "2026-12-07");
    expect(r.ok).toBe(true);
  });
});

describe("fails", () => {
  it("with no exceptions — the same report the old gate failed on", () => {
    const r = evaluate(zodChain(), [], "2026-12-07");
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([
      "zod: GHSA-MRHX-C7XC-M3W5 (high)",
      "openai: through zod",
      "@browserbasehq/stagehand: through openai",
    ]);
  });

  it.each(["moderate", "high", "critical"])("on a %s advisory no exception names", (severity) => {
    const r = evaluate(zodChain({ foo: { via: [advisory("GHSA-aaaa-bbbb-cccc", severity)] } }), [ZOD], "2026-12-07");
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([`foo: GHSA-AAAA-BBBB-CCCC (${severity})`]);
  });

  it("on the excepted advisory reported against a different package", () => {
    const r = evaluate(
      zodChain({ other: { via: [advisory("GHSA-mrhx-c7xc-m3w5", "high")] } }),
      [ZOD],
      "2026-12-07",
    );
    expect(r.failures).toEqual(["other: GHSA-MRHX-C7XC-M3W5 (high)"]);
  });

  it("on a dependant that has a second, unexcepted reason to be flagged", () => {
    const report = zodChain();
    report.vulnerabilities.openai.via = ["zod", advisory("GHSA-dddd-eeee-ffff", "moderate")] as never;
    const r = evaluate(report, [ZOD], "2026-12-07");
    expect(r.failures).toEqual([
      "openai: GHSA-DDDD-EEEE-FFFF (moderate)",
      "@browserbasehq/stagehand: through openai",
    ]);
  });

  it("the day after the exception expires, and says so", () => {
    const r = evaluate(zodChain(), [ZOD], "2027-02-01");
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toMatch(/exception for GHSA-mrhx-c7xc-m3w5 in zod expired on 2027-01-31/);
    expect(r.failures).toContain("zod: GHSA-MRHX-C7XC-M3W5 (high)");
  });

  it("when an exception matches nothing, so it is removed with the fix", () => {
    const r = evaluate({ auditReportVersion: 2, vulnerabilities: {} }, [ZOD], "2026-12-07");
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([
      "exception for GHSA-mrhx-c7xc-m3w5 in zod matches nothing in this audit. Remove it from scripts/check-audit.ts and SECURITY.md.",
    ]);
  });

  it("on a chain through a package the report does not list", () => {
    const r = evaluate({ vulnerabilities: { foo: { via: ["ghost"] } } }, [], "2026-12-07");
    expect(r.failures).toEqual(["foo: through ghost, which the report does not list"]);
  });

  it("on an unrecognised severity rather than guessing it is low", () => {
    const r = evaluate({ vulnerabilities: { foo: { via: [advisory("GHSA-aaaa-bbbb-cccc", "severe")] } } }, [], "2026-12-07");
    expect(r.failures).toEqual(["foo: GHSA-AAAA-BBBB-CCCC (unrecognised (severe))"]);
  });

  it.each([
    ["npm's error object", { error: { code: "ENOAUDIT", summary: "no lockfile" } }],
    ["no vulnerabilities key", { auditReportVersion: 2 }],
    ["an array", []],
    ["nothing", undefined],
  ])("on a report it cannot read: %s", (_label, report) => {
    const r = evaluate(report, [ZOD], "2026-12-07");
    expect(r.ok).toBe(false);
    expect(r.failures[0]).toMatch(/could not read the npm audit report/);
  });
});

describe("the shipped exception list", () => {
  it("names each advisory by GHSA id and package, with a real date and a reason", () => {
    for (const e of EXCEPTIONS) {
      expect(e.advisory).toMatch(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
      expect(e.package).not.toBe("");
      expect(e.expires).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(e.expires))).toBe(false);
      expect(e.reason.length).toBeGreaterThan(20);
    }
  });

  it("does not run more than three months from when it was added", () => {
    // A long-dated exception is a permanent one with extra steps. This pins
    // the current entry; a renewal edits both the date and this bound.
    for (const e of EXCEPTIONS) expect(e.expires <= "2027-03-07").toBe(true);
  });
});

describe("running the gate as a script", () => {
  it("recognises itself as the entry point from any path", () => {
    // resolve() gives the platform's own form: C:\\... on the Windows runners.
    const script = resolve("gate dir", "check-audit.ts");
    expect(isEntryPoint(pathToFileURL(script).href, script)).toBe(true);
    expect(isEntryPoint(pathToFileURL(script).href, resolve("other.ts"))).toBe(false);
    expect(isEntryPoint(pathToFileURL(script).href, undefined)).toBe(false);
  });

  it(
    "audits when started from a directory whose path needs encoding",
    () => {
      // The entry check used to compare against `file://${argv[1]}` by hand;
      // from a path like this one (a space, and on macOS a symlinked temp
      // directory) and from any path on Windows, the script exited 0 without
      // auditing. With no lockfile there, a gate that runs must fail.
      const dir = mkdtempSync(join(tmpdir(), "audit gate "));
      try {
        for (const file of ["scripts/check-audit.ts", "src/core/entry-point.ts"]) {
          mkdirSync(dirname(join(dir, file)), { recursive: true });
          copyFileSync(resolve(file), join(dir, file));
        }
        const script = join(dir, "scripts", "check-audit.ts");
        const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
        const r = spawnSync(process.execPath, [tsxCli, script], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, GITHUB_ACTIONS: "" },
        });
        expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(1);
        expect(r.stderr).toContain("dependency audit failed");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

/**
 * The installed tree: what `npm install pixelcheck` actually resolves, which
 * the lockfile does not pin. The dogfood workflow audits it with
 * `--installed-tree`. Each tree has its own exception list that must match
 * there; the other tree's list applies when it matches but may miss.
 */
const UNDICI: AuditException = {
  advisory: "GHSA-2m5v-pch6-74hx",
  package: "undici",
  expires: "2027-03-07",
  reason: "test",
};

function undiciChain() {
  return {
    auditReportVersion: 2,
    vulnerabilities: {
      undici: { name: "undici", severity: "high", via: [advisory("GHSA-2m5v-pch6-74hx", "high")] },
      "@ai-sdk/provider-utils": { name: "@ai-sdk/provider-utils", severity: "moderate", via: ["undici"] },
    },
  };
}

describe("the other tree's exceptions (alsoAccepted)", () => {
  it("apply when they match", () => {
    const r = evaluate(undiciChain(), [], "2026-12-08", [UNDICI]);
    expect(r.failures).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.excepted.join("\n")).toMatch(/@ai-sdk\/provider-utils: only through undici/);
  });

  it("do not fail the gate when they match nothing", () => {
    const r = evaluate({ auditReportVersion: 2, vulnerabilities: {} }, [], "2026-12-08", [UNDICI]);
    expect(r).toEqual({ ok: true, failures: [], excepted: [] });
  });

  it("still expire", () => {
    const r = evaluate(undiciChain(), [], "2027-03-08", [UNDICI]);
    expect(r.ok).toBe(false);
    expect(r.failures.join("\n")).toMatch(/GHSA-2m5v-pch6-74hx in undici expired on 2027-03-07/);
    // Once expired it no longer covers the finding either.
    expect(r.failures.join("\n")).toMatch(/^undici: GHSA-2M5V-PCH6-74HX \(high\)$/m);
  });

  it("leave the tree's own list bound to match", () => {
    const r = evaluate({ auditReportVersion: 2, vulnerabilities: {} }, [UNDICI], "2026-12-08", [ZOD]);
    expect(r.ok).toBe(false);
    expect(r.failures.join("\n")).toMatch(/exception for GHSA-2m5v-pch6-74hx in undici matches nothing/);
  });

  it("do not cover another advisory in the same package", () => {
    const report = undiciChain();
    report.vulnerabilities.undici.via.push(advisory("GHSA-aaaa-bbbb-cccc", "moderate"));
    const r = evaluate(report, [], "2026-12-08", [UNDICI]);
    expect(r.ok).toBe(false);
    expect(r.failures.join("\n")).toMatch(/undici: GHSA-AAAA-BBBB-CCCC \(moderate\)/);
  });
});

describe("the shipped installed-tree exception list", () => {
  it("names each advisory by GHSA id and package, once, with a real date and a reason", () => {
    const seen = new Set<string>();
    for (const e of INSTALLED_TREE_EXCEPTIONS) {
      expect(e.advisory).toMatch(/^GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/);
      expect(e.package).not.toBe("");
      expect(e.expires).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(e.expires))).toBe(false);
      expect(e.reason.length).toBeGreaterThan(20);
      const key = `${e.package} ${e.advisory}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
    }
  });

  it("does not run more than three months from when it was added", () => {
    for (const e of INSTALLED_TREE_EXCEPTIONS) expect(e.expires <= "2027-03-07").toBe(true);
  });

  it("does not overlap the lockfile list", () => {
    for (const e of INSTALLED_TREE_EXCEPTIONS) {
      expect(EXCEPTIONS.some((x) => x.advisory === e.advisory && x.package === e.package)).toBe(false);
    }
  });

  it("is recorded in SECURITY.md, advisory by advisory", () => {
    const sec = readFileSync(resolve("SECURITY.md"), "utf8");
    for (const e of INSTALLED_TREE_EXCEPTIONS) expect(sec, e.advisory).toContain(e.advisory);
  });
});

describe("the trees it audits", () => {
  it("without arguments: the repository's lockfile and the component's, each against the same accepted list", () => {
    const trees = treesToAudit({});
    expect(trees.map((t) => t.cwd)).toEqual([REPO_ROOT, join(REPO_ROOT, "agent-component")]);
    expect(trees[0]!.exceptions).toBe(EXCEPTIONS);
    // An exception for the repository need not match in the component's tree.
    expect(trees[1]!.exceptions).toEqual([]);
    expect(trees[1]!.alsoAccepted).toEqual(EXCEPTIONS);
  });

  it("with --installed-tree: that directory only", () => {
    const [tree, ...rest] = treesToAudit({ installedTree: "/tmp/x" });
    expect(rest).toEqual([]);
    expect(tree).toMatchObject({ cwd: "/tmp/x", exceptions: INSTALLED_TREE_EXCEPTIONS, alsoAccepted: EXCEPTIONS });
  });
});

describe("the accepted lists today", () => {
  // The natural-language component brought undici 5 into every install. It is
  // optional now, so a fresh install has nothing to accept.
  it("are empty, and SECURITY.md accepts nothing either", () => {
    expect(EXCEPTIONS).toEqual([]);
    expect(INSTALLED_TREE_EXCEPTIONS).toEqual([]);
    const sec = readFileSync(resolve("SECURITY.md"), "utf8");
    expect(sec).not.toContain("GHSA-2m5v-pch6-74hx");
    expect(sec).not.toMatch(/accepted until \d{4}/);
  });
});

describe("command-line arguments", () => {
  it("audits the repository tree with no arguments", () => {
    expect(parseArgs([])).toEqual({});
  });

  it("audits an installed tree with --installed-tree <dir>", () => {
    expect(parseArgs(["--installed-tree", "/tmp/x"])).toEqual({ installedTree: "/tmp/x" });
  });

  it.each([[["--installed-tree"]], [["--installed-tree", ""]], [["--bogus"]], [["/tmp/x"]], [["--installed-tree", "a", "b"]]])(
    "rejects %j instead of silently auditing the wrong tree",
    (argv) => {
      expect(parseArgs(argv)).toHaveProperty("error");
    },
  );

  it(
    "audits the directory it is given, not the one it runs from",
    () => {
      // Run from the repository (whose lockfile audits clean) against an empty
      // directory with no lockfile: a gate that honours the argument fails.
      const dir = mkdtempSync(join(tmpdir(), "audit-installed-"));
      try {
        const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
        const r = spawnSync(process.execPath, [tsxCli, resolve("scripts/check-audit.ts"), "--installed-tree", dir], {
          encoding: "utf8",
          env: { ...process.env, GITHUB_ACTIONS: "" },
        });
        expect(r.status, `stdout: ${r.stdout}\nstderr: ${r.stderr}`).toBe(1);
        expect(r.stderr).toContain(`installed tree at ${dir}`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe("the dogfood workflow audits the tree it installs", () => {
  // The installed-tree exceptions are only checked for staleness when this
  // step runs. Without it, the list would keep accepting advisories that may
  // have cleared, and nothing would look at what a fresh install gets.
  interface Step {
    id?: string;
    name?: string;
    run?: string;
    if?: string;
    env?: Record<string, string>;
    "continue-on-error"?: unknown;
  }
  const wf = parse(readFileSync(resolve(".github/workflows/dogfood.yml"), "utf8")) as {
    on?: Record<string, unknown>;
    jobs?: Record<string, { steps?: Step[] }>;
  };
  const steps = wf.jobs?.dogfood?.steps ?? [];
  const installAt = steps.findIndex((s) => s.id === "install");
  const auditAt = steps.findIndex((s) => (s.run ?? "").includes("scripts/check-audit.ts --installed-tree"));

  it("runs on pull requests and on pushes to main", () => {
    expect(wf.on).toHaveProperty("pull_request");
    expect(wf.on).toHaveProperty("push");
  });

  it("has an installed-tree audit step after the tarball is installed", () => {
    expect(installAt).toBeGreaterThanOrEqual(0);
    expect(auditAt).toBeGreaterThan(installAt);
  });

  it("points the audit at the directory the install step created", () => {
    const step = steps[auditAt];
    expect(step?.env?.DOGFOOD_DIR).toBe("${{ steps.install.outputs.dogfood_dir }}");
    expect(step?.run).toContain('--installed-tree "$DOGFOOD_DIR"');
  });

  it("can fail the job: no condition and no continue-on-error", () => {
    const step = steps[auditAt];
    expect(step?.if).toBeUndefined();
    expect(step?.["continue-on-error"]).toBeUndefined();
  });
});
