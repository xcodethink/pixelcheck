/**
 * Scores of audit units and runs, where "not scored" is not 0.
 *
 * A unit whose critic produced no score has `scores: []`, and its
 * `overall_score` is 0: a functional scenario with no visual review, or a
 * unit whose review failed. That 0 means the unit was not scored. It is
 * left out of every average and shown as "Not scored", so a passing
 * functional check does not read as a page that scored 0 and pull a run's
 * score, its history and the `--min-score` gate down with it.
 *
 * A history row keeps a run's average in a column that cannot be empty.
 * A run in which no unit was scored stores 0 there and has no dimension
 * averages, which is how it is told apart from a run that scored 0.
 */

/** Shown in place of a score for a unit or run that was not scored. */
export const NOT_SCORED_TEXT = "Not scored";

/** Whether the unit's critic produced at least one score. */
export function isUnitScored(unit: { scores?: readonly unknown[] }): boolean {
  return (unit.scores?.length ?? 0) > 0;
}

/**
 * The average `overall_score` of the scored units, with how many were
 * scored. `average` is null when none was.
 */
export function averageUnitScore(
  units: ReadonlyArray<{ scores?: readonly unknown[]; overall_score: number }>,
): { average: number | null; scored: number; total: number } {
  const scored = units.filter(isUnitScored);
  return {
    average: scored.length > 0 ? scored.reduce((sum, u) => sum + u.overall_score, 0) / scored.length : null,
    scored: scored.length,
    total: units.length,
  };
}

/** Whether any unit of a run saved in history was scored. */
export function isRunScored(entry: { dimensionAverages: Record<string, number> }): boolean {
  return Object.keys(entry.dimensionAverages).length > 0;
}

/**
 * Who gave a run its scores: the AI that called PixelCheck, a model, or
 * null when no AI did. That is a run without scores, or with only the
 * accessibility score, which `assert_a11y` counts by rules at no cost.
 */
export function judgedBy(byCaller: boolean, dimensions: readonly string[], costUsd: number): "caller" | "model" | null {
  if (byCaller) return "caller";
  const byRules = costUsd === 0 && dimensions.every((d) => d === "accessibility");
  return dimensions.length === 0 || byRules ? null : "model";
}
