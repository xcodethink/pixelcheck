import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _pricedModelIdsForTests,
  _resetUnpricedWarningsForTests,
  estimateCost,
} from "../src/core/llm.js";
import { getLogger } from "../src/core/logger.js";

/**
 * Models are billed at Anthropic's published rates, and a model missing from
 * the table is never billed below any of them.
 *
 * The table once charged Opus 4.6 at three times its price, so the planner
 * and computer-use defaults tripped budget caps early, and Haiku 4.5 at 80%
 * of its price, so the economy navigator was under-counted. The Haiku alias
 * without a date, and every model released after the table was written,
 * fell back to the top rate.
 */
const M = 1_000_000;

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
    expect(estimateCost("claude-opus-4-6", M, 0)).toBe(5);
    expect(estimateCost("claude-opus-4-6", 0, M)).toBe(25);
  });

  it("bills Haiku 4.5 at $1 in / $5 out, under its alias and its dated id", () => {
    for (const id of ["claude-haiku-4-5", "claude-haiku-4-5-20251001"]) {
      expect(estimateCost(id, M, 0)).toBe(1);
      expect(estimateCost(id, 0, M)).toBe(5);
    }
  });

  it.each([
    ["claude-fable-5-2", 8, 40],
    ["claude-fable-5-1", 10, 50],
    ["claude-opus-5-6", 4, 20],
    ["claude-opus-5-5", 4, 20],
    ["claude-opus-4-8", 5, 25],
    ["claude-sonnet-5-6", 2, 10],
    ["claude-sonnet-5", 2, 10],
  ])("bills %s at $%d in / $%d out", (id, rateIn, rateOut) => {
    expect(estimateCost(id, M, 0)).toBe(rateIn);
    expect(estimateCost(id, 0, M)).toBe(rateOut);
  });

  it("bills Haiku 5.5 by prompt length, switching above 100,000 tokens", () => {
    // $0.10 / $0.50 up to 100,000 prompt tokens; $0.50 / $2.50 above.
    expect(estimateCost("claude-haiku-5-5", 100_000, 0)).toBeCloseTo(0.01, 9);
    expect(estimateCost("claude-haiku-5-5", 100_001, 0)).toBeCloseTo(
      (100_001 * 0.5) / M,
      9,
    );
    expect(estimateCost("claude-haiku-5-5", 50_000, M)).toBeCloseTo(
      (50_000 * 0.1 + M * 0.5) / M,
      9,
    );
    expect(estimateCost("claude-haiku-5-5", 200_000, M)).toBeCloseTo(
      (200_000 * 0.5 + M * 2.5) / M,
      9,
    );
  });

  it("raises no unpriced-model warning for any model in the table", () => {
    for (const id of _pricedModelIdsForTests()) estimateCost(id, 1000, 1000);
    expect(warn).not.toHaveBeenCalled();
  });

  it("bills an unknown model at no less than any priced model, at any prompt length", () => {
    for (const input of [1000, 200_000, M]) {
      const unknown = estimateCost("some-future-model", input, M);
      for (const id of _pricedModelIdsForTests()) {
        expect(unknown).toBeGreaterThanOrEqual(estimateCost(id, input, M));
      }
    }
  });

  it("keeps the unknown-model rate at $15 / $75 whatever the table holds", () => {
    expect(estimateCost("some-future-model", M, 0)).toBe(15);
    expect(estimateCost("some-future-model", 0, M)).toBe(75);
  });
});
