import type { Issue } from "./types.js";

const RANK: Record<Issue["severity"], number> = { low: 0, medium: 1, high: 2, critical: 3 };

/**
 * `issues` with one entry for each description and step. Of those that
 * repeat, the most severe is kept, in the place of the first.
 */
export function uniqueIssues(issues: readonly Issue[]): Issue[] {
  const kept = new Map<string, Issue>();
  for (const issue of issues) {
    const key = JSON.stringify([issue.step_id ?? null, issue.description]);
    const before = kept.get(key);
    if (!before || RANK[issue.severity] > RANK[before.severity]) kept.set(key, issue);
  }
  return [...kept.values()];
}
