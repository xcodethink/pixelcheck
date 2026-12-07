import { describe, it, expect } from "vitest";
import { evaluate, EXCEPTIONS, type AuditException } from "../scripts/check-audit.js";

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
