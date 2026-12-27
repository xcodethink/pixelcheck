/**
 * Which runs need the natural-language component (Stagehand).
 *
 * It has to be decided before the browser starts: the component attaches
 * over a debugging port that can only be opened at launch, and any program
 * on this machine can connect to that port while the browser is open. A run
 * that does not need the component is driven over Playwright's own pipe and
 * opens no port.
 */
import { requireAgentComponent } from "./agent-component.js";
import type { Scenario, Step } from "./types.js";

/**
 * - `required`: the run cannot be done without the component.
 * - `if-installed`: the run may use it, so it is attached when it is there.
 * - `none`: nothing in the run uses it.
 */
export type AgentNeed = "required" | "if-installed" | "none";

/**
 * What each step type needs. `computer_use`, `assert_visual` and the rest
 * work on the Playwright page, with a model of their own or none. A `custom`
 * step's handler is the user's code, which gets the component as
 * `ctx.stagehand` and may or may not call it.
 */
const STEP_NEEDS: Record<Step["type"], AgentNeed> = {
  act: "required",
  extract: "required",
  observe: "required",
  custom: "if-installed",
  visit: "none",
  wait_for: "none",
  assert_visual: "none",
  assert_dom: "none",
  assert_a11y: "none",
  check_email: "none",
  screenshot: "none",
  computer_use: "none",
};

/** The steps a model does or judges. What the code of a `custom` step calls is its own matter. */
const MODEL_STEPS: ReadonlySet<Step["type"]> = new Set(["act", "extract", "observe", "assert_visual", "computer_use"]);

/**
 * What in a scenario takes a model, and so an API key: its step types, or
 * `["autonomous"]` when a model drives it. Empty when nothing does; such a
 * run sends no page anywhere and costs nothing.
 */
export function modelWork(scenario: Pick<Scenario, "mode" | "steps">): string[] {
  if (scenario.mode === "autonomous") return ["autonomous"];
  return [...new Set((scenario.steps ?? []).map((step) => step.type))].filter((type) => MODEL_STEPS.has(type));
}

export class MissingKeyError extends Error {
  /** `scenarios` are those of the run; the message names the ones a model works in. */
  constructor(scenarios: Iterable<Pick<Scenario, "name" | "mode" | "steps">>) {
    const named = [...scenarios].flatMap((s) => (modelWork(s).length > 0 ? [`"${s.name}" (${modelWork(s).join(", ")})`] : []));
    const more = named.length > 3 ? ` and ${named.length - 3} more` : "";
    super(
      `ANTHROPIC_API_KEY is not set, and this run needs a model for ${named.slice(0, 3).join(", ")}${more}.\n` +
        "  Set the key, or run only scenarios without such steps (--scenario <id>).\n" +
        "  An AI assistant can do an audit itself, without a key: that is the MCP tool audit_url.",
    );
    this.name = "MissingKeyError";
  }
}

/**
 * What a scenario needs. One the model drives always needs the component,
 * since the steps are written while it runs.
 */
export function agentNeed(scenario: Pick<Scenario, "mode" | "steps">): AgentNeed {
  if (scenario.mode === "autonomous") return "required";
  const needs = (scenario.steps ?? []).map((step) => STEP_NEEDS[step.type]);
  if (needs.includes("required")) return "required";
  return needs.includes("if-installed") ? "if-installed" : "none";
}

/**
 * Refuse a run that needs the component when it is not installed. Called
 * before anything starts, so the answer is one message that names the
 * scenarios, and not one failure per unit.
 */
export async function requireAgentFor(scenarios: Iterable<Pick<Scenario, "name" | "mode" | "steps">>): Promise<void> {
  const names = new Set<string>();
  for (const s of scenarios) if (agentNeed(s) === "required") names.add(`"${s.name}"`);
  if (names.size === 0) return;
  const shown = [...names].slice(0, 3).join(", ");
  const more = names.size > 3 ? ` and ${names.size - 3} more` : "";
  await requireAgentComponent(names.size === 1 ? `The scenario ${shown}` : `This run (scenarios ${shown}${more})`);
}
