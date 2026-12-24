import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetUnpricedWarningsForTests,
  estimateCost,
} from "../src/core/llm.js";
import { getLogger } from "../src/core/logger.js";

/**
 * The default models are billed at Anthropic's published rates, and a model
 * missing from the table is never billed below any of them.
 *
 * The table once charged Opus 4.6 at three times its price, so the planner
 * and computer-use defaults tripped budget caps early, and Haiku 4.5 at 80%
 * of its price, so the economy navigator was under-counted. The Haiku alias
 * without a date was not in the table at all and fell back to the top rate.
 */
const PRICED_IDS = [
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
];

describe("estimateCost — published rates", () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _resetUnpricedWarningsForTests();
    warn = vi.spyOn(getLogger("llm"), "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    _resetUnpricedWarningsForTests();
  });

  it("bills Opus 4.6 at $5 in / $25 out per million tokens", () => {
    expect(estimateCost("claude-opus-4-6", 1_000_000, 0)).toBe(5);
    expect(estimateCost("claude-opus-4-6", 0, 1_000_000)).toBe(25);
  });

  it("bills Haiku 4.5 at $1 in / $5 out, under its alias and its dated id", () => {
    for (const id of ["claude-haiku-4-5", "claude-haiku-4-5-20251001"]) {
      expect(estimateCost(id, 1_000_000, 0)).toBe(1);
      expect(estimateCost(id, 0, 1_000_000)).toBe(5);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("bills an unknown model at no less than any priced model", () => {
    const unknown = estimateCost("some-future-model", 1_000_000, 1_000_000);
    for (const id of PRICED_IDS) {
      expect(unknown).toBeGreaterThanOrEqual(
        estimateCost(id, 1_000_000, 1_000_000),
      );
    }
  });

  it("keeps the unknown-model rate at $15 / $75, above models dearer than the defaults", () => {
    // A fallback taken from the table would drop to the Opus 4.6 rate and
    // under-count a model that costs more than every default model.
    expect(estimateCost("some-future-model", 1_000_000, 0)).toBe(15);
    expect(estimateCost("some-future-model", 0, 1_000_000)).toBe(75);
    expect(
      estimateCost("some-future-model", 1_000_000, 1_000_000),
    ).toBeGreaterThan(estimateCost("claude-opus-4-6", 1_000_000, 1_000_000));
  });
});
