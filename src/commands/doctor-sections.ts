/**
 * The two readiness sections of a doctor report.
 *
 * - `mcp`: what the MCP page tools and reviews need. Node, the browser, a
 *   real launch. No API key: the AI that calls the tools does the reviewing,
 *   and the audits.
 * - `audit`: what audits by a model and model calls also need — the API key, the
 *   Anthropic API, a project's config, scenarios and personas.
 *
 * The key is optional: without it the report has no failure, and says that
 * audits by a model are not ready and what needs the key. Kept apart from doctor.ts so
 * callers (the MCP tool) can read a report without pulling in the checks.
 */

export type DoctorSection = "mcp" | "audit";

/** What a section covers, as its heading in the rendered report. */
export const SECTION_TITLES: Record<DoctorSection, string> = {
  mcp: "MCP page tools, reviews and audits by the AI that calls (see, act with fixed steps, judge, compare, diagnose, extract, audit_url, explore_url; no API key needed)",
  audit: "Audits and reviews by a model (the command line's run and explore, calibrate_critic, act/note steps)",
};

/** The npm package does not have docs/, so this is the whole address. */
export const INSTALL_GUIDE = "https://github.com/xcodethink/pixelcheck/blob/main/docs/INSTALLATION.md";

interface CheckLike {
  name: string;
  status: "ok" | "warn" | "fail" | "skip";
  section?: DoctorSection;
}

/** Number of failed checks in `section`. */
export function sectionFailures(checks: readonly CheckLike[], section: DoctorSection): number {
  return checks.filter((c) => c.section === section && c.status === "fail").length;
}

/** True when no API key is set: not a failure, but no model can be called. */
export function keyMissing(checks: readonly CheckLike[]): boolean {
  return checks.some((c) => c.name === "ANTHROPIC_API_KEY" && c.status === "skip");
}

/** True when a browser was started for this report. Without that, "ready" would be a guess. */
export function browserStarted(checks: readonly CheckLike[]): boolean {
  return checks.some((c) => c.name === "Browser launch" && c.status === "ok");
}

/** True when nothing stops an audit by a model, or a model call. */
export function auditsReady(checks: readonly CheckLike[]): boolean {
  return !keyMissing(checks) && sectionFailures(checks, "audit") === 0;
}

/**
 * Exit code for what the caller wants to use: `all` fails on any failed
 * check (the default, as before), `mcp` only on a failed MCP check.
 */
export function exitCodeFor(checks: readonly CheckLike[], target: "all" | "mcp"): 0 | 1 {
  if (target === "mcp") return sectionFailures(checks, "mcp") > 0 ? 1 : 0;
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}
