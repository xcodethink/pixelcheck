import { describe, expect, it } from "vitest";
import { uniqueIssues } from "../src/core/unique-issues.js";
import type { Issue } from "../src/core/types.js";

function issue(description: string, over: Partial<Issue> = {}): Issue {
  return { severity: "low", step_id: "s1", description, recommendation: "r", ...over };
}

describe("uniqueIssues", () => {
  it("keeps issues apart that differ in their text or their step", () => {
    const issues = [issue("a"), issue("b"), issue("a", { step_id: "s2" }), issue("a", { step_id: undefined })];
    expect(uniqueIssues(issues)).toEqual(issues);
  });

  it("does not confuse a step's id with the start of a description", () => {
    const issues = [issue("b c", { step_id: "a" }), issue("c", { step_id: "a b" })];
    expect(uniqueIssues(issues)).toHaveLength(2);
  });

  it("keeps the first of two equal ones, and the more severe of two that are not", () => {
    const first = issue("a", { recommendation: "first" });
    expect(uniqueIssues([first, issue("a", { recommendation: "second" })])).toEqual([first]);
    const severe = issue("a", { severity: "critical" });
    expect(uniqueIssues([first, issue("b"), severe])).toEqual([severe, issue("b")]);
    expect(uniqueIssues([severe, first])).toEqual([severe]);
  });
});
