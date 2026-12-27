/** What `see` says of a page beside its picture and text, and that a part that fails takes nothing else with it. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { see, type OpenFn, type SeeOptions } from "../../src/core/primitives/see.js";
import { SeeResultSchema } from "../../src/core/result-schema.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const gone = async (): Promise<never> => {
  throw new Error("the tab is gone");
};
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "see-diagnostics-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const look = (over: Record<string, unknown>, opts: Partial<SeeOptions> = {}, onPage: Record<string, unknown> = {}) => see({
  url: "https://shop.example/", artifactsRoot: dir, ...opts,
  _open: (async () => ({
    page: { url: () => "https://shop.example/", title: async () => "Shop", screenshot: async () => PNG, evaluate: gone, ...onPage },
    consoleErrors: [], close: async () => {}, ...over,
  })) as unknown as OpenFn,
});
const scored = () => vi.fn(async () => ({ text: JSON.stringify({ verdicts: [], summary: "Plain." }), inputTokens: 100, outputTokens: 10, costUsd: 0.002 }));

describe("the page's own account", () => {
  it("holds its traffic, cookies, storage and speed", async () => {
    const network = { total: 3 };
    const result = await look({
      whitebox: { collect: async () => ({ popups: [], network, cookies: [], storage: { local: 1 } }) },
      performance: { snapshot: async () => ({ lcp_ms: 900 }) },
    });
    expect(result.diagnostics).toMatchObject({ collected_at: "always", network, storage: { local: 1 }, performance: { lcp_ms: 900 } });
  });

  it("leaves out a part that cannot be read, and the picture stays", async () => {
    const result = await look({ whitebox: { collect: gone }, performance: { snapshot: async () => ({ lcp_ms: 900 }) } });
    expect(result.status).toBe("ok");
    expect(result.screenshot).not.toBeNull();
    expect(Object.keys(result.diagnostics!).sort()).toEqual(["collected_at", "performance"]);
    expect(Object.keys((await look({ performance: { snapshot: gone } })).diagnostics!)).toEqual(["collected_at"]);
  });

  it("a page whose text cannot be read is still shown", async () => {
    const result = await look({});
    expect(SeeResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "ok", dom: null, title: "Shop" });
  });
});

describe("a visual score", () => {
  it("is not made without a goal in the mode that asks for one, and says why", async () => {
    const vision = scored();
    const result = await look({}, { visualScoring: "auto", _callVision: vision });
    expect(vision).not.toHaveBeenCalled();
    expect(result.diagnostics!.visual).toMatchObject({ scored: false, skip_reason: "no_goal" });
    expect(result.cost_usd).toBe(0);
  });

  it("is not paid for when there is no picture to score", async () => {
    const vision = scored();
    const result = await look({}, { visualScoring: "eager", _callVision: vision }, { screenshot: gone });
    expect(vision).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "error", error: expect.stringContaining("the tab is gone"), screenshot: null, cost_usd: 0 });
  });

  it("is part of what the call cost", async () => {
    const vision = scored();
    const result = await look({}, { visualScoring: "eager", _callVision: vision });
    expect(vision).toHaveBeenCalledTimes(1);
    expect(result.cost_usd).toBeCloseTo(0.002, 10);
  });
});
