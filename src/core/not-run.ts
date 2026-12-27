/** The units a run planned and did not get to, in the same words on the terminal and in every report. */
import type { AuditRun } from "./types.js";

export const budgetSpent = (budgetUsd: number): string =>
  `The budget of $${budgetUsd} was spent, so no new unit started. Raise --budget (or budget_usd), or run fewer units with --scenario.`;

/** `2 of 4 planned unit(s) did not run`, and why. Undefined when every unit ran, or when the result does not say what was planned. */
export function notRun(audit: AuditRun): { count: string; why: string } | undefined {
  const { planned, total } = audit.summary;
  if (!(planned > total)) return undefined;
  return { count: `${planned - total} of ${planned} planned unit(s) did not run`, why: whyNotRun(audit) };
}

/** A result written before the reasons were kept has none, so it gets the two there can be. */
export function whyNotRun(audit: AuditRun): string {
  const reasons = new Set(audit.not_run?.map((unit) => unit.reason));
  return reasons.size > 0 ? [...reasons].join(" ") : "A unit is skipped when the budget cap stops new units or its persona is missing.";
}
