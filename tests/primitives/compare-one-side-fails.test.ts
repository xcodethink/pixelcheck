/**
 * compare when one of its two pages cannot be had: which one it was, what
 * was paid for so far, and that no comparison is asked for or made up.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { see } = vi.hoisted(() => ({ see: vi.fn() }));
vi.mock("../../src/core/primitives/see.js", async (original) => ({ ...(await original<object>()), see }));

import { compare, type CompareOptions } from "../../src/core/primitives/compare.js";
import { CompareResultSchema } from "../../src/core/result-schema.js";

let dir: string;
let picture: string;
const vision = vi.fn(async () => ({
  text: JSON.stringify({ per_criterion: [{ criterion_id: "clear", score_a: 4, score_b: 8, winner: "b", rationale: "clearer" }], overall_winner: "b", summary: "B is clearer." }),
  inputTokens: 100, outputTokens: 20, costUsd: 0.01,
}));
const page = (url: string, over: Record<string, unknown> = {}) => ({
  status: "ok", url_input: url, url_final: url, title: url, loaded_at: new Date().toISOString(),
  screenshot: { path: picture, sha256: "0", bytes: 1, width: 1, height: 1 }, dom: null, console: null, cost_usd: 0, ...over,
});
const run = (over: Partial<CompareOptions> = {}) => compare({
  a: { url: "https://old.example/" }, b: { url: "https://new.example/" }, mode: "fast",
  customCriteria: [{ id: "clear", label: "Clear", description: "Is it clear?" }] as never,
  artifactsRoot: path.join(dir, "out"), _callVision: vision, ...over,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "compare-side-"));
  picture = path.join(dir, "page.png");
  fs.writeFileSync(picture, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
  see.mockReset().mockImplementation(async ({ url }: { url: string }) => page(url));
  vision.mockClear();
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a quick comparison", () => {
  it.each([
    ["could not be opened", { status: "error", error: "The site did not answer.", screenshot: null }, "compare: capture failed for https://new.example/: The site did not answer."],
    ["failed without a reason", { status: "error", screenshot: null }, "compare: capture failed for https://new.example/: unknown"],
    ["gave no picture", { screenshot: null }, "compare: capture had no screenshot for https://new.example/"],
  ])("names the page that %s, and asks no model", async (_name, over, error) => {
    see.mockImplementation(async ({ url }: { url: string }) => page(url, url.includes("new") ? over : {}));
    const result = await run();
    expect(CompareResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "error", error, overall_winner: "tie", per_criterion: [], cost_usd: 0 });
    expect(vision).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(path.join(result.artifacts_dir, "compare.json"), "utf8"))).toMatchObject({ status: "error", error });
  });

  it("says which of the two was not the page asked for", async () => {
    const page_problem = { kind: "blocked", evidence: ["HTTP 403"] };
    see.mockImplementation(async ({ url }: { url: string }) => page(url, url.includes("old") ? { page_problem } : {}));
    const result = await run();
    expect(result).toMatchObject({ status: "ok", overall_winner: "b", side_a: { page_problem }, cost_usd: 0.01 });
    expect(result.side_b).not.toHaveProperty("page_problem");
  });

  it("says which of the two was still loading", async () => {
    see.mockImplementation(async ({ url }: { url: string }) => page(url, url.includes("new") ? { may_still_be_loading: true } : {}));
    const result = await run();
    expect(CompareResultSchema.safeParse(result).error).toBeUndefined();
    expect(result.side_b.may_still_be_loading).toBe(true);
    expect(result.side_a).not.toHaveProperty("may_still_be_loading");
  });
});

describe("a double-blind comparison", () => {
  const judged = (ok: boolean, cost_usd: number) => ({
    status: ok ? "ok" : "error", ...(ok ? {} : { error: "The model declined." }), url_input: "u", url_final: "u", title: "t", verdicts: [], findings: [],
    screenshot: { path: picture }, dom: null, console: null, cost_usd,
  });

  it("says which side was not judged, and still counts what both cost", async () => {
    const _judge = vi.fn(async (opts: { url?: string }) => judged(!opts.url!.includes("new"), 0.02));
    const result = await run({ mode: "double_blind", _judge: _judge as never });
    expect(result).toMatchObject({ status: "error", error: "compare: side B judge failed: The model declined." });
    expect(result.cost_usd).toBeCloseTo(0.04, 10);
    expect(vision).not.toHaveBeenCalled();
  });

  it("says which of the two was still loading", async () => {
    const _judge = vi.fn(async (opts: { url?: string }) => ({ ...judged(true, 0.02), ...(opts.url!.includes("new") ? { may_still_be_loading: true } : {}) }));
    const result = await run({ mode: "double_blind", _judge: _judge as never });
    expect(result.side_b.may_still_be_loading).toBe(true);
    expect(result.side_a).not.toHaveProperty("may_still_be_loading");
  });

  it("does not compare a page of which there is no picture", async () => {
    const _judge = vi.fn(async (opts: { url?: string }) => ({ ...judged(true, 0.02), ...(opts.url!.includes("new") ? { screenshot: null } : {}) }));
    const result = await run({ mode: "double_blind", _judge: _judge as never });
    expect(result).toMatchObject({ status: "error", error: "compare: missing captures for synthesis call" });
    expect(vision).not.toHaveBeenCalled();
  });
});
