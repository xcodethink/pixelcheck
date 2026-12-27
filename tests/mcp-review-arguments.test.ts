/**
 * What a call to judge, compare, diagnose or extract asks for, and what comes
 * of it: the page is opened the way the arguments say, the criteria are the
 * ones named, and an argument the tool could not use is named in the reply
 * instead of being dropped in silence. The real handler and the real tools,
 * with a stand-in for the browser and none for a model.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const page = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>>, reply: {} as Record<string, unknown> }));
// Whole, not on top of the original: loading that one loads judge.js with it, which then opens a real browser.
vi.mock("../src/core/primitives/see.js", () => ({
  DEFAULT_VIEWPORT: { width: 1280, height: 800 },
  DEFAULT_LOCALE: "en-US",
  DEFAULT_TIMEZONE: "UTC",
  DEFAULT_PERSONA_ID: "see-default-desktop",
  DEFAULT_CRITIC_MODEL: "claude-sonnet-4-6",
  see: vi.fn(async (opts: Record<string, unknown>) => {
    page.calls.push(opts);
    await (opts._read as ((page: unknown) => Promise<void>) | undefined)?.({});
    return { ...page.reply, url_input: opts.url, url_final: opts.url };
  }),
}));
vi.mock("../src/agent/dom-summary.js", async (original) => ({ ...(await original<object>()), readPageText: vi.fn(async () => "Basic 9") }));
vi.mock("../src/core/llm.js", async (original) => ({ ...(await original<object>()), callVision: vi.fn() }));

import { callVision } from "../src/core/llm.js";
import { _resetCacheForTests } from "../src/core/result-cache.js";
import type { JudgementRequest } from "../src/core/result-schema.js";
import type { ToolContent } from "../src/mcp/result.js";
import { ALL_TOOLS, makeCallToolHandler } from "../src/mcp/server.js";
import { textOf } from "./helpers/reply-text.js";

const handle = makeCallToolHandler(
  { get: (name) => ALL_TOOLS.find((t) => t.name === name) },
  () => undefined,
  () => null,
  () => null,
);

/** Call a tool; `text` is every text block of the reply, `json` the first. */
async function call(name: string, args: Record<string, unknown>) {
  const extra = { signal: new AbortController().signal, requestId: 1, sendNotification: async () => undefined };
  const reply = (await handle({ method: "tools/call", params: { name, arguments: args } }, extra as never)) as { content: ToolContent[]; isError?: boolean };
  const text = reply.content.filter((b) => b.type === "text").map(textOf);
  const json = (): Record<string, unknown> => JSON.parse(text[0]!) as Record<string, unknown>;
  return { isError: reply.isError, text: text.join("\n"), json, asked: () => json() as unknown as JudgementRequest };
}

const URL = "https://shop.example/";
const TOOLS = ["judge", "compare", "diagnose", "extract"] as const;
/** The arguments that name the page of each tool. */
const PAGE = {
  judge: { url: URL },
  compare: { a: { url: URL }, b: { url: `${URL}new` } },
  diagnose: { url: URL },
  extract: { url: URL, instruction: "the price" },
};

let home: string;

beforeEach(async () => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "review-args-")));
  vi.stubEnv("PIXELCHECK_HOME", home);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("PIXELCHECK_JUDGE_BY", "");
  vi.stubEnv("PIXELCHECK_INLINE_IMAGE", "");
  const shot = path.join(home, "page.png");
  await sharp({ create: { width: 800, height: 600, channels: 3, background: { r: 240, g: 240, b: 240 } } }).png().toFile(shot);
  page.calls = [];
  page.reply = {
    title: "Shop",
    loaded_at: "2026-01-01T00:00:00.000Z",
    status: "ok",
    dom: null,
    console: null,
    screenshot: { path: shot, sha256: "0" },
    note: null,
    persona_id: "default",
    artifacts_dir: home,
    cost_usd: 0,
    duration_ms: 1,
  };
  vi.mocked(callVision).mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  // Windows does not delete a database that is open.
  _resetCacheForTests();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("how the page is opened", () => {
  const OPENED = { waitFor: "networkidle", timeoutMs: 20_000, headless: true };
  const asked = { wait_for: "networkidle", timeout_ms: 20_000, headless: true };

  it.each(TOOLS)("%s waits for what the call names, as long as it allows", async (name) => {
    const reply = await call(name, { ...PAGE[name], ...asked });
    expect(reply.isError, reply.text).toBeUndefined();
    expect(reply.text).not.toContain("Argument check");
    for (const opened of page.calls) expect(opened).toMatchObject(OPENED);
    page.calls = [];
    await call(name, { ...PAGE[name], wait_for: "#prices" });
    expect(page.calls[0]).toMatchObject({ waitFor: { type: "selector", selector: "#prices" } });
  });

  it.each(["judge", "compare", "extract"] as const)("%s takes the parts of the page the call names", async (name) => {
    await call(name, { ...PAGE[name], full_page: false, include_dom: false, include_console: true });
    expect(page.calls[0]).toMatchObject({ fullPage: false, includeDom: false, includeConsole: true });
  });

  it.each(["judge", "diagnose", "extract"] as const)("%s takes the viewport whole or not at all, and says when half of it is missing", async (name) => {
    await call(name, { ...PAGE[name], viewport_width: 390, viewport_height: 844 });
    expect(page.calls[0]!.viewport).toEqual({ width: 390, height: 844 });
    page.calls = [];
    const half = await call(name, { ...PAGE[name], viewport_width: 390 });
    expect(page.calls[0]!.viewport).toBeUndefined();
    expect(half.text).toContain("Argument check");
    expect(half.text).toContain("viewport_height");
  });

  it("compare gives each side its own viewport", async () => {
    await call("compare", { a: { url: URL, viewport_width: 390, viewport_height: 844 }, b: { url: `${URL}new` } });
    const viewportOf = (url: string): unknown => page.calls.find((c) => c.url === url)!.viewport;
    expect(viewportOf(URL)).toEqual({ width: 390, height: 844 });
    expect(viewportOf(`${URL}new`)).toBeUndefined();
  });

  it("extract reads only the part of the page the selector names", async () => {
    const { readPageText } = await import("../src/agent/dom-summary.js");
    await call("extract", { ...PAGE.extract, selector: "main" });
    expect(vi.mocked(readPageText).mock.lastCall?.[1]).toBe("main");
  });
});

describe("the criteria of a review", () => {
  const own = { id: "price_shown", label: "Price", description: "The price is on the page." };
  /** What the review is scored by, as the reply lists it. */
  const criteriaOf = async (name: "judge" | "compare" | "diagnose", rubrics: unknown, custom: unknown) => {
    const names = name === "diagnose" ? ["visual_rubrics", "visual_custom_criteria"] : ["rubrics", "custom_criteria"];
    const reply = await call(name, { ...PAGE[name], [names[0]!]: rubrics, [names[1]!]: custom });
    expect(reply.isError, reply.text).toBeUndefined();
    return { ids: reply.asked().criteria.map((c) => c.id), text: reply.text };
  };

  it.each(["judge", "compare", "diagnose"] as const)("%s has those of the rubrics and the caller's own", async (name) => {
    const { ids: looks } = await criteriaOf(name, undefined, undefined);
    const { ids: tricks } = await criteriaOf(name, ["dark_pattern"], undefined);
    expect(looks).toHaveLength(8);
    expect(tricks).toHaveLength(12);
    expect((await criteriaOf(name, ["custom"], [own])).ids).toEqual(["price_shown"]);
    expect((await criteriaOf(name, ["aesthetic", "dark_pattern"], [own])).ids).toEqual([...looks, ...tricks, "price_shown"]);
  });

  it.each(["judge", "compare", "diagnose"] as const)("%s leaves out what it cannot use, and names it", async (name) => {
    const unlabelled = { id: "x", description: "No label." };
    const { ids, text } = await criteriaOf(name, ["custom", "beauty"], [own, unlabelled, "contrast", null]);
    expect(ids).toEqual(["price_shown"]);
    expect(text).toContain("Argument check");
    for (const place of [/rubrics\[1\]/, /custom_criteria\[1\]/, /custom_criteria\[2\]/]) expect(text).toMatch(place);
  });

  it("goes back to the usual ones when none of the caller's can be used", async () => {
    const { ids, text } = await criteriaOf("judge", ["beauty"], "contrast");
    expect(ids).toHaveLength(8);
    expect(text).toContain("custom_criteria");
  });
});

describe("a page that is not named, or not to be opened", () => {
  it.each([
    ["judge", {}, /either `url` or `capture` is required/],
    ["judge", { capture: { url_final: URL, title: "Shop" } }, /either `url` or `capture` is required/],
    ["compare", { b: { url: URL } }, /`a` is required/],
    ["compare", { a: { url: URL } }, /`b` is required/],
    ["compare", { a: "https://shop.example", b: { url: URL } }, /side a must be an object/],
    ["compare", { a: { url: URL }, b: { capture: {} } }, /side b requires either url or capture/],
    ["diagnose", {}, /`url` is required/],
  ])("%s refuses %j and opens nothing", async (name, args, message) => {
    const reply = await call(name, args);
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(message);
    expect(page.calls).toEqual([]);
  });

  it.each(TOOLS)("%s does not open a private address", async (name) => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
    const inside = "http://192.168.1.1/admin";
    const reply = await call(name, name === "compare" ? { a: { url: URL }, b: { url: inside } } : { url: inside, instruction: "x" });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/private/i);
    expect(page.calls).toEqual([]);
  });
});

describe("a review by a model", () => {
  beforeEach(() => {
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
    vi.stubEnv("AUDIT_RESULT_CACHE_PATH", path.join(home, "cache.db"));
    vi.stubEnv("AUDIT_RESULT_CACHE_DISABLED", "");
    vi.mocked(callVision).mockImplementation(
      async () => ({ text: JSON.stringify({ verdicts: [{ criterion_id: "price_shown", score: 6, rationale: "Seen.", evidence: [] }] }), costUsd: 0.01 }) as never,
    );
  });
  const own = { rubrics: ["custom"], custom_criteria: [{ id: "price_shown", label: "Price", description: "Shown." }] };

  it("is paid for once while its result is kept, and again when the call asks for a new one", async () => {
    const ask = async (more: Record<string, unknown> = {}) => (await call("judge", { url: URL, ...own, ...more })).json();
    expect(await ask()).toMatchObject({ overall_score: 6, cost_usd: 0.01, cache: { hit: false } });
    expect(await ask()).toMatchObject({ overall_score: 6, cost_usd: 0, cache: { hit: true, cost_saved_usd: 0.01 } });
    expect(await ask({ cache_ttl_ms: 0 })).toMatchObject({ cost_usd: 0.01, cache: { hit: false } });
    expect(await ask({ cache_bust: true })).toMatchObject({ cost_usd: 0.01, cache: { hit: false } });
    expect((await ask({ cache: false })).cache).toBeUndefined();
    expect(callVision).toHaveBeenCalledTimes(4);
  });

  it("goes to the model the call names", async () => {
    await call("judge", { url: URL, ...own, model: "claude-haiku-4-5" });
    expect(vi.mocked(callVision).mock.lastCall?.[0]).toMatchObject({ model: "claude-haiku-4-5" });
  });

  it("compare says which side was not the page that was asked for", async () => {
    vi.mocked(callVision).mockResolvedValue({
      text: JSON.stringify({ per_criterion: [{ criterion_id: "price_shown", winner: "a", score_a: 8, score_b: 3, rationale: "Seen." }], overall_winner: "a", summary: "A." }),
      costUsd: 0.01,
    } as never);
    page.reply.page_problem = { kind: "captcha", evidence: ["a CAPTCHA on it", "hardly any other content"] };
    const reply = await call("compare", { ...PAGE.compare, ...own, mode: "fast" });
    expect(reply.isError, reply.text).toBeUndefined();
    expect(reply.json()).toMatchObject({ mode: "fast", overall_winner: "a" });
    expect(reply.text).toMatch(/\nSide a: .*CAPTCHA/);
    expect(reply.text).toMatch(/\nSide b: .*CAPTCHA/);
    expect(callVision).toHaveBeenCalledTimes(1);
  });
});
