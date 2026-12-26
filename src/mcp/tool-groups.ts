/**
 * The groups of tools, and which of them this server offers.
 *
 * `PIXELCHECK_TOOLS` in the server's environment names the groups to offer:
 * `core`, `core,test`, `all`. Without it all are. A client that shows its
 * model every tool from the start then spends less on those the project does
 * not need. `core` is always there: the audits work in its sessions, and a
 * long call of any group is followed with `job_status`.
 *
 * A name that is no group is said when the server starts, by
 * `list_capabilities` and by `doctor` (startup.ts), and never leaves a user
 * without tools: the groups that do exist are offered, and all of them when
 * none does.
 */
import { clipText } from "../core/error-text.js";

export const TOOL_GROUPS = {
  core: ["see", "act", "session", "handoff", "wait_for_human", "job_status", "job_cancel", "doctor", "list_capabilities"],
  review: ["judge", "compare", "diagnose", "extract"],
  test: ["run_tests"],
  audit: ["audit_url", "explore_url", "get_last_report", "list_personas", "list_scenarios", "calibrate_critic"],
} as const satisfies Record<string, readonly string[]>;

export type ToolGroup = keyof typeof TOOL_GROUPS;

const GROUPS = Object.keys(TOOL_GROUPS) as ToolGroup[];
const EVERY: ReadonlySet<ToolGroup> = new Set(GROUPS);

function chosen(): { on: ReadonlySet<ToolGroup>; unknown: string[] } {
  const names = (process.env.PIXELCHECK_TOOLS ?? "").toLowerCase().split(/[\s,]+/).filter((name) => name !== "");
  const known = names.filter((name): name is ToolGroup => EVERY.has(name as ToolGroup));
  const unknown = names.filter((name) => name !== "all" && !EVERY.has(name as ToolGroup));
  const all = names.includes("all") || known.length === 0;
  return { on: all ? EVERY : new Set<ToolGroup>(["core", ...known]), unknown };
}

/** The groups this server offers. */
export function groupsOn(): ReadonlySet<ToolGroup> {
  return chosen().on;
}

function groupOf(tool: string): ToolGroup | undefined {
  return GROUPS.find((group) => (TOOL_GROUPS[group] as readonly string[]).includes(tool));
}

/** Whether this server offers `tool`. */
export function toolIsOn(tool: string): boolean {
  const group = groupOf(tool);
  return group !== undefined && groupsOn().has(group);
}

/** The setting that offers `group` too, with those offered now. */
function settingWith(group: ToolGroup): string {
  const on = groupsOn();
  return `PIXELCHECK_TOOLS=${GROUPS.filter((name) => on.has(name) || name === group).join(",")}`;
}

/** The groups this server does not offer, each with its tools and the setting that turns it on. */
export function groupsOff(): Array<{ group: ToolGroup; tools: string[]; turn_on: string }> {
  const on = groupsOn();
  return GROUPS.filter((group) => !on.has(group)).map((group) => ({ group, tools: [...TOOL_GROUPS[group]], turn_on: settingWith(group) }));
}

/** The reply to a call of `tool` when its group is off; null when it is on, or no tool. */
export function toolOffReply(tool: string): string | null {
  const group = groupOf(tool);
  if (!group || groupsOn().has(group)) return null;
  return (
    `${tool} is turned off in this server: its tool group, ${group}, is not in PIXELCHECK_TOOLS. ` +
    `To turn it on, ask the user to set ${settingWith(group)} in the environment of this MCP server, or to remove PIXELCHECK_TOOLS for all tools, and to restart it.`
  );
}

/** What is wrong with `PIXELCHECK_TOOLS`, for the person who set it; null when nothing is. */
export function toolsSettingProblem(): string | null {
  const { on, unknown } = chosen();
  if (unknown.length === 0) return null;
  const offered = on.size === GROUPS.length ? "all tools" : `the tools of ${[...on].join(" and ")}`;
  return `PIXELCHECK_TOOLS names ${clipText(unknown.map((name) => JSON.stringify(name)).join(", "), 80)}, which is no tool group, so this server offers ${offered}. The groups are ${GROUPS.join(", ")}, or all.`;
}
