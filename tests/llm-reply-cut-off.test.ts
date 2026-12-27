/**
 * Reading a model's JSON reply that was cut off, at every place it can be
 * cut: what is read is always a part of what the model was saying, never a
 * value it did not give, and as much of it as was finished.
 */
import { describe, expect, it } from "vitest";

import { extractJson } from "../src/core/llm.js";

const WHOLE = {
  summary: 'The "Buy" button\nis \\ hidden } ] {',
  scores: [7, 10, 3.25, -1],
  passed: false,
  none: null,
  findings: [
    { severity: "high", at: { x: 120, y: 45 }, tags: ["a,b", "c:d"] },
    { severity: "low", at: {}, tags: [] },
  ],
  "a key: with [signs]": true,
};

/** Whether `part` is `whole` with something missing at its end, all the way down. */
function isPartOf(part: unknown, whole: unknown): boolean {
  if (Array.isArray(part)) {
    return Array.isArray(whole) && part.length <= whole.length && part.every((v, i) => isPartOf(v, whole[i]));
  }
  if (typeof part === "object" && part !== null) {
    const all = whole as Record<string, unknown>;
    const names = Object.keys(part);
    return names.every((k, i) => k === Object.keys(all)[i] && isPartOf((part as Record<string, unknown>)[k], all[k]));
  }
  return part === whole;
}

/** How many plain values it holds. */
function values(v: unknown): number {
  if (typeof v !== "object" || v === null) return 1;
  return Object.values(v).reduce((n: number, x) => n + values(x), 0);
}

for (const [layout, text] of [
  ["on one line", JSON.stringify(WHOLE)],
  ["over several lines", JSON.stringify(WHOLE, null, 2)],
] as const) {
  describe(`a reply ${layout}, cut off`, () => {
    /** The whole value written first ends here; before that there is nothing to keep. */
    const firstDone = text.indexOf("{", 3) + 2;

    it("never gives a value the model did not write", () => {
      for (let cut = 1; cut <= text.length; cut++) {
        let got: unknown;
        try {
          got = extractJson(text.slice(0, cut));
        } catch {
          continue;
        }
        expect(isPartOf(got, WHOLE), `cut to ${JSON.stringify(text.slice(0, cut))} gave ${JSON.stringify(got)}`).toBe(true);
      }
    });

    it("keeps everything that was finished, wherever the cut is", () => {
      let kept = 0;
      for (let cut = firstDone; cut <= text.length; cut++) {
        const start = text.slice(0, cut);
        let got: unknown;
        expect(() => (got = extractJson(start)), `cut after ${JSON.stringify(start.slice(-30))}`).not.toThrow();
        // One more character can finish a value, never undo one.
        expect(values(got), `cut after ${JSON.stringify(start.slice(-30))}`).toBeGreaterThanOrEqual(kept);
        kept = values(got);
      }
      expect(kept).toBe(values(WHOLE));
    });

    it("reads it the same inside a code fence with words around it", () => {
      expect(extractJson(`Here you go:\n\`\`\`json\n${text}\n\`\`\`\nAnything else?`)).toEqual(WHOLE);
      const cut = text.slice(0, text.indexOf('"passed"') - 1);
      const inFence = extractJson(`\`\`\`json\n${cut}\n\`\`\``);
      expect(isPartOf(inFence, WHOLE)).toBe(true);
      expect(values(inFence)).toBeGreaterThan(1);
    });
  });
}
