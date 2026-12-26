/**
 * Which runs need the natural-language component (Stagehand).
 *
 * It has to be decided before the browser starts: the component attaches
 * over a debugging port that can only be opened at launch, and any program
 * on this machine can connect to that port while the browser is open. A run
 * that does not need the component is driven over Playwright's own pipe and
 * opens no port.
 */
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
