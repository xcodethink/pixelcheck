/**
 * The settle step and a page that polls.
 *
 * While content is on its way the step looks again every 100 ms and goes
 * on once a look finds nothing open. A page that polls has such moments
 * between its requests. The step used to look once more after that
 * moment; when the next poll had started by then, the complete page was
 * flagged as possibly still loading. The decision now rests on the look
 * that found the moment.
 */
import { describe, it, expect, vi } from "vitest";
import type { Page } from "playwright";

import { settleAfterLoad, type RequestTracker } from "../src/core/page-settle.js";

/** A page whose stability checks all pass and that shows no placeholder. */
function stablePage(): Page {
  const evaluate = vi.fn(async (_fn: unknown, arg?: unknown) =>
    // The placeholder check passes its pattern as a string; the stability
    // phases pass a number or nothing and are answered "settled".
    typeof arg === "string" ? false : true,
  );
  return { waitForLoadState: vi.fn(async () => undefined), evaluate } as unknown as Page;
}

/** Open requests as a poll would show them: the given counts, then `rest`. */
function polling(counts: number[], rest: number): RequestTracker & { looks: () => number } {
  let looks = 0;
  return {
    pending: () => {
      const n = looks < counts.length ? counts[looks]! : rest;
      looks++;
      return n;
    },
    documents: () => 0,
    stop: () => undefined,
    looks: () => looks,
  };
}

describe("settleAfterLoad with a page that polls", () => {
  it("goes on at a moment with no request open, even when the next poll has started", async () => {
    // Open at the first look, none at the second, and from then on the
    // next poll is always open.
    const requests = polling([1, 0], 1);
    expect(await settleAfterLoad(stablePage(), requests)).toBe(true);
  });

  it("flags a page whose request stays open for the whole budget", async () => {
    const requests = polling([], 1);
    const started = Date.now();
    expect(await settleAfterLoad(stablePage(), requests)).toBe(false);
    expect(Date.now() - started).toBeLessThan(3_500);
  });
});
