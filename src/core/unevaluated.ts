/**
 * The units of a run that nobody looked at.
 *
 * With the model out of reach, the review step fails, is recorded as a
 * warning, and the unit reads "passed with issues": good news about a site
 * nothing ever saw. What tells it is that it should have a score and has none.
 */
import { modelWork } from "./needs-agent.js";
import type { Scenario, ScenarioRunResult } from "./types.js";
import { isUnitScored } from "./unit-score.js";

/**
 * The units without the score they should have.
 *
 * A functional scenario has no step that gives a score, and is judged by its
 * steps. When a model does some of them and one did not pass, the unit is
 * listed all the same: that can be the model, not the site.
 */
export function unevaluatedUnits<U extends Pick<ScenarioRunResult, "scenario_id" | "scores" | "steps">>(
  units: readonly U[],
  scenarios: ReadonlyMap<string, Pick<Scenario, "mode" | "steps">>,
): U[] {
  return units.filter((unit) => {
    if (isUnitScored(unit)) return false;
    const scenario = scenarios.get(unit.scenario_id);
    if (!scenario || scenario.mode === "autonomous") return true;
    if (scenario.steps?.some((step) => step.type === "assert_visual" || step.type === "assert_a11y")) return true;
    return modelWork(scenario).length > 0 && unit.steps.some((step) => step.status !== "pass");
  });
}
