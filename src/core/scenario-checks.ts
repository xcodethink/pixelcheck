/**
 * What a scenario file gets wrong that its schema lets through: a field that
 * does not exist, which the schema drops, and a criterion that is met
 * whatever the page does. In a check either means that nothing is checked
 * and the check passes, so there it is an error; elsewhere it is a warning.
 */
import { closestName, isPlainObject, nearestFirst } from "./schema-problems.js";
import { AssertDomStepSchema, ScenarioSchema, StepSchema, SuccessCriterionSchema } from "./types.js";

type Fields = Record<string, unknown>;

/** Reversed, a step's own fields come before those every step has. */
const namesIn = (schema: { shape: object }): string[] => Object.keys(schema.shape).reverse();

const STEP_FIELDS = new Map(StepSchema.options.map((step) => [step.shape.type.value as string, namesIn(step).filter((f) => f !== "type")]));
const ANY_STEP_FIELD = [...new Set([...STEP_FIELDS.values()].flat())];
const DOM_EXPECTED = namesIn(AssertDomStepSchema.shape.expected.unwrap());
const CRITERION_FIELDS = namesIn(SuccessCriterionSchema);
const CRITERION_EXPECTED = namesIn(SuccessCriterionSchema.shape.expected.unwrap());

/** What a criterion of each kind can expect. Without any of these it is always met. */
const LIMITS: Record<string, string[]> = {
  network: ["url_pattern", "method", "status_range", "max_duration_ms"],
  performance: ["lcp_max_ms", "cls_max", "inp_max_ms", "fcp_max_ms", "ttfb_max_ms", "transfer_bytes_max"],
  error: ["console_error_max", "console_warning_max", "pageerror_max", "request_failure_max"],
  interaction: ["must_change", "url_must_change", "title_must_change", "interactive_must_change", "min_text_length_delta"],
};

/** The steps that read `timeout`. */
const TIMED = ["visit", "wait_for", "assert_dom", "custom"];

/** The problems of a scenario file's content, as it was parsed and before the schema reads it. */
export function scenarioProblems(scenario: unknown): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isPlainObject(scenario)) return { errors, warnings };

  /** One error for each field of `given` that is not in `fields`. */
  const refuseUnknown = (given: unknown, fields: string[], place: string, owner: string, prefix = ""): void => {
    if (!isPlainObject(given)) return;
    for (const name of Object.keys(given).filter((f) => f !== "type" && !fields.includes(f))) {
      const nearest = nearestFirst(name, fields).map((f) => prefix + f);
      errors.push(`${place}: \`${prefix}${name}\` is not a field of ${owner}. Its fields, nearest first: ${nearest.join(", ")}.`);
    }
  };

  const checkStep = (step: Fields, place: string): void => {
    const type = String(step.type);
    const fields = STEP_FIELDS.get(type);
    if (!fields) return;
    if (step.timeout !== undefined && !TIMED.includes(type)) {
      warnings.push(`${place}: \`timeout\` has no effect on ${type}.${type === "check_email" ? " Use `wait_seconds`." : ""}`);
    }
    if (/^(assert|check)_/.test(type)) {
      refuseUnknown(step, fields, place, type);
      if (type === "assert_dom") refuseUnknown(step.expected, DOM_EXPECTED, place, type, "expected.");
      if (step.language !== undefined && type === "check_email") warnings.push(`${place}: \`language\` is not checked. Put words of that language in \`expected_body_contains\`.`);
      return;
    }
    for (const name of Object.keys(step).filter((f) => f !== "type" && !fields.includes(f))) {
      const meant = closestName(name, fields);
      // A note of the author's own is dropped without a word, as it always was.
      if (!meant && type !== "wait_for" && !closestName(name, ANY_STEP_FIELD)) continue;
      warnings.push(`${place}: \`${name}\` is not a field of ${type} and is ignored.${meant ? ` Did you mean \`${meant}\`?` : ""}`);
    }
    const [waited, ...ignored] = type === "wait_for" ? ["selector", "text", "ms"].filter((f) => step[f] !== undefined) : [];
    for (const name of ignored) warnings.push(`${place}: wait_for waits for \`${waited}\` only; \`${name}\` is ignored. Use a second wait_for step for it.`);
  };

  const checkCriterion = (criterion: Fields, place: string): void => {
    refuseUnknown(criterion, CRITERION_FIELDS, place, "a success criterion");
    refuseUnknown(criterion.expected, CRITERION_EXPECTED, place, "a success criterion", "expected.");
    const limits = LIMITS[String(criterion.verification)];
    const expected = isPlainObject(criterion.expected) ? criterion.expected : {};
    if (!limits || limits.some((f) => expected[f] !== undefined && expected[f] !== false && expected[f] !== "")) return;
    errors.push(`${place}: a \`${String(criterion.verification)}\` criterion needs at least one of these in \`expected\`, or it is always met: ${limits.join(", ")}.`);
  };

  each(scenario.steps, (step, i) => checkStep(step, typeof step.id === "string" ? `step "${step.id}"` : `steps.${i}`));
  each(scenario.success_criteria, (c, i) => checkCriterion(c, typeof c.id === "string" ? `success criterion "${c.id}"` : `success_criteria.${i}`));

  const autonomous = scenario.mode === "autonomous";
  if (!autonomous && isFilled(scenario.success_criteria)) {
    errors.push("`success_criteria` are checked only with `mode: autonomous`. Add that, or check the same with steps such as assert_dom.");
  }
  if (autonomous && isFilled(scenario.steps)) warnings.push("`steps` are not run with `mode: autonomous`. Put them in a scenario of their own.");
  const known = namesIn(ScenarioSchema);
  for (const name of Object.keys(scenario)) {
    const meant = known.includes(name) ? undefined : closestName(name, known);
    if (meant) warnings.push(`\`${name}\` is not a field of a scenario and is ignored. Did you mean \`${meant}\`?`);
  }
  return { errors, warnings };
}

const isFilled = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

function each(list: unknown, visit: (item: Fields, index: number) => void): void {
  if (Array.isArray(list)) list.forEach((item, i) => isPlainObject(item) && visit(item, i));
}
