/**
 * A browser that does not measure something (src/agent/signals/performance.ts)
 * gives null for it. A 0 would say that nothing on the page moved.
 */
import * as vm from "node:vm";
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";

import { PerformanceSignalCollector, type PerformanceSignal } from "../src/agent/signals/performance.js";

type Entry = { startTime?: number; value?: number; name?: string; duration?: number };

/** Run the collector in a browser that measures `supported`, with these entries. */
async function measure(supported: string[] | undefined, entries: Record<string, Entry[]> = {}): Promise<PerformanceSignal> {
  class PerformanceObserver {
    static supportedEntryTypes = supported;
    constructor(private readonly told: (list: { getEntries: () => Entry[] }) => void) {}
    observe({ type }: { type: string }) {
      // An unknown type is ignored, without an error.
      const seen = supported?.includes(type) ? (entries[type] ?? []) : [];
      if (seen.length > 0) this.told({ getEntries: () => seen });
    }
  }
  const window: Record<string, unknown> = {
    performance: { now: () => 5, getEntriesByType: () => [] },
    PerformanceObserver,
  };
  window.window = window;
  vm.createContext(window);
  const page = {
    addInitScript: async (script: string) => void vm.runInContext(script, window),
    evaluate: async (script: unknown) => (typeof script === "string" ? undefined : (window.__avCollect as () => PerformanceSignal)()),
  } as unknown as Page;
  const collector = new PerformanceSignalCollector(page);
  await collector.attach();
  return collector.snapshot();
}

describe("the performance of a page", () => {
  it("is null for what the browser does not measure", async () => {
    for (const supported of [["paint", "navigation"], [], undefined]) {
      expect(await measure(supported)).toMatchObject({ cls: null, lcp_ms: null, inp_ms: null, fcp_ms: null });
    }
  });

  it("is 0 for a page on which nothing moved, where that is measured", async () => {
    expect(await measure(["layout-shift", "event"])).toMatchObject({ cls: 0, inp_ms: null });
  });

  it("adds up what is measured", async () => {
    const signal = await measure(["layout-shift", "largest-contentful-paint"], {
      "layout-shift": [{ value: 0.1 }, { value: 0.25 }],
      "largest-contentful-paint": [{ startTime: 120 }, { startTime: 340 }],
    });
    expect(signal.cls).toBeCloseTo(0.35);
    expect(signal.lcp_ms).toBe(340);
  });
});
