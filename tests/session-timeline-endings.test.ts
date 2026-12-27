/** What the timeline of a run shows for each way it can end, and for events that lack a field. */
import { describe, expect, it } from "vitest";

import type { AgentEvent } from "../src/agent/events.js";
import { deriveTimeline } from "../src/observer/session-store.js";

const event = (sequence: number, type: AgentEvent["type"], data: Record<string, unknown> = {}): AgentEvent => ({
  type, timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, sequence)).toISOString(), session_id: "s", sequence, data,
});
const rows = (...events: AgentEvent[]) => deriveTimeline(events).map((s) => [s.kind, s.status, s.label]);

describe("the end of a run", () => {
  it.each([
    ["convergence:goal_met", "ok", "goal_met"],
    ["convergence:budget_exceeded", "warn", "budget_exceeded"],
    ["convergence:loop_detected", "warn", "loop_detected"],
    ["convergence:stuck", "warn", "stuck"],
    ["convergence:no_progress", "warn", "no_progress"],
  ] as const)("%s is on it", (type, status, label) => {
    expect(rows(event(1, type))).toEqual([["other", status, label]]);
  });

  it("has a row for the start and the end of the session", () => {
    expect(rows(event(0, "session:start"), event(9, "session:end"))).toEqual([
      ["session", "ok", "Session started"],
      ["session", "ok", "Session ended"],
    ]);
  });
});

describe("the rows between", () => {
  it("names a criterion that was met by its description, or by its id", () => {
    expect(rows(event(1, "criterion:met", { id: "c1", description: "The order is confirmed" }), event(2, "criterion:met", { id: "c2" }))).toEqual([
      ["criterion", "ok", "[OK] The order is confirmed"],
      ["criterion", "ok", "[OK] c2"],
    ]);
  });

  it("counts the steps of a plan, and says which kind of change a new one is", () => {
    expect(rows(event(1, "plan:created", { steps: [{}, {}] }), event(2, "plan:created"), event(3, "plan:revised"), event(4, "plan:revised", { kind: "micro_skip" }))).toEqual([
      ["plan", "ok", "Plan created (2 steps)"],
      ["plan", "ok", "Plan created (0 steps)"],
      ["plan", "ok", "Plan revised (full)"],
      ["plan", "ok", "Plan revised (micro_skip)"],
    ]);
  });

  it("shows a scripted step like an action, and one that passed with a warning as a warning", () => {
    expect(rows(event(1, "step:start", { step_id: "s1", description: "Open the page" }), event(2, "step:complete", { step_id: "s1", status: "warn" }))).toEqual([
      ["action", "warn", "Open the page"],
    ]);
  });

  it("does not make a row for an end whose start it never saw", () => {
    expect(rows(event(1, "action:complete", { action_id: "a9", status: "pass" }), event(2, "step:failed"))).toEqual([]);
  });
});
