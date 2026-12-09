/**
 * The two readiness sections of a doctor report.
 *
 * - `mcp`: what the MCP page tools need — `see`, and `act` with fixed
 *   steps. Node, the browser, a real launch. No API key.
 * - `audit`: what audits and model calls also need — the API key, the
 *   Anthropic API, a project's config, scenarios and personas.
 *
 * A machine without a key is ready for the first and not the second, and
 * the report says so instead of one verdict for both. Kept apart from
 * doctor.ts so callers (the MCP tool) can read a report without pulling in
 * the checks.
 */

export type DoctorSection = "mcp" | "audit";

/** What a section covers, as its heading in the rendered report. */
export const SECTION_TITLES: Record<DoctorSection, string> = {
  mcp: "MCP page tools (see, act with fixed steps; no API key needed)",
  audit:
    "Audits and model calls (audit_url, explore_url, judge, compare, extract, diagnose, calibrate_critic, see with goal, act/note steps)",
};

interface CheckLike {
  status: "ok" | "warn" | "fail" | "skip";
  section?: DoctorSection;
}

/** Number of failed checks in `section`. */
export function sectionFailures(checks: readonly CheckLike[], section: DoctorSection): number {
  return checks.filter((c) => c.section === section && c.status === "fail").length;
}

/**
 * Exit code for what the caller wants to use: `all` fails on any failed
 * check (the default, as before), `mcp` only on a failed MCP check.
 */
export function exitCodeFor(checks: readonly CheckLike[], target: "all" | "mcp"): 0 | 1 {
  if (target === "mcp") return sectionFailures(checks, "mcp") > 0 ? 1 : 0;
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}
