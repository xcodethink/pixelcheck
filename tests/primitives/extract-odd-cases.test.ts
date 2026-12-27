/**
 * extract: schemas that are nearly right, what is said about the page beside
 * the data, and that a failure of the one never costs the other.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const page = vi.hoisted(() => ({ text: "" }));
vi.mock("../../src/agent/dom-summary.js", async (original) => ({
  ...(await original<object>()),
  readPageText: vi.fn(async () => page.text),
}));

import { openJudgement } from "../../src/core/judgement/store.js";
import {
  answerExtract, extract, jsonSchemaToZod, REQUEST_TEXT_MAX, requestExtract,
  type ExtractMaterial, type ExtractOptions, type OpenedExtractor,
} from "../../src/core/primitives/extract.js";
import { ExtractResultSchema, JudgementRequestSchema, type JudgementRequest } from "../../src/core/result-schema.js";

const object = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties) });
let home: string;
let picture: Buffer;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "extract-odd-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  picture ??= await sharp({ create: { width: 40, height: 30, channels: 3, background: "#eee" } }).png().toBuffer();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("a schema", () => {
  it("with two types for a field takes a value of either", () => {
    const shape = jsonSchemaToZod(object({ price: { type: ["number", "string"] }, stock: { type: ["integer", "boolean", "null"] } }));
    expect(shape.safeParse({ price: 9, stock: 3 }).success).toBe(true);
    expect(shape.safeParse({ price: "on request", stock: true }).success).toBe(true);
    expect(shape.safeParse({ price: "on request", stock: null }).success).toBe(true);
    expect(shape.safeParse({ price: true, stock: 1.5 }).success).toBe(false);
  });

  it("can say that a field is always null", () => {
    const shape = jsonSchemaToZod(object({ discount: { type: "null" } }));
    expect(shape.safeParse({ discount: null }).success).toBe(true);
    expect(shape.safeParse({ discount: 0 }).success).toBe(false);
  });

  it.each([
    ["no type at the top", {}, /root schema must have type "object" \(got "<missing>"\)/],
    ["a list at the top", { type: "array", items: { type: "string" } }, /must have type "object" \(got "array"\)/],
    ["a field without a type", object({ name: { description: "the name" } }), /unsupported type "<missing>" at name — supported: object, array/],
    ["a list that does not say of what", object({ plans: { type: "array" } }), /array at plans requires an "items" schema/],
    ["a keyword it cannot check, deep inside", object({ plans: { type: "array", items: { anyOf: [] } } }), /unsupported JSON Schema keyword "anyOf" at plans\[\]/],
  ])("with %s is refused, and says where", (_name, schema, message) => {
    expect(() => jsonSchemaToZod(schema)).toThrow(message);
  });

  it("without any fields is an object of its own, not a failure", () => {
    expect(jsonSchemaToZod({ type: "object" }).safeParse({}).success).toBe(true);
  });
});

/** A page that is open, with `over` in place of what a real one has. */
function opened(over: Record<string, unknown> = {}, onPage: Record<string, unknown> = {}): ExtractOptions["_openStagehand"] {
  return async () => ({
    page: {
      url: () => "https://shop.example/pricing",
      title: async () => "Pricing",
      on: () => undefined,
      screenshot: async () => picture,
      evaluate: async () => { throw new Error("nothing runs in this page"); },
      ...onPage,
    },
    context: null,
    consoleErrors: [],
    extract: async () => ({ price: 9 }),
    readMetrics: async () => ({ extractPromptTokens: 0, extractCompletionTokens: 0 }),
    close: async () => {},
    ...over,
  }) as unknown as OpenedExtractor;
}
const read = (over: Partial<ExtractOptions>) =>
  extract({ url: "https://shop.example/pricing", instruction: "the price", artifactsRoot: path.join(home, "out"), ...over });
const scores = async () => ({
  text: JSON.stringify({ verdicts: [], summary: "Plain." }), inputTokens: 100, outputTokens: 10, costUsd: 0.002,
});

describe("beside the data", () => {
  it("the page's traffic, cookies, storage and speed are given", async () => {
    const network = { total: 3 };
    const performance = { lcp_ms: 900 };
    const result = await read({
      _openStagehand: opened({
        whitebox: { collect: async () => ({ popups: [], network, cookies: [], storage: { local: 1 } }) },
        performance: { snapshot: async () => performance },
      }),
    });
    expect(result.data).toEqual({ price: 9 });
    expect(result.diagnostics).toMatchObject({ collected_at: "always", network, storage: { local: 1 }, performance });
    expect(result.diagnostics).not.toHaveProperty("visual");
  });

  it("a part that cannot be collected is left out, and the data stays", async () => {
    const result = await read({
      _openStagehand: opened({
        whitebox: { collect: async () => { throw new Error("the tab is gone"); } },
        performance: { snapshot: async () => { throw new Error("the tab is gone"); } },
      }),
    });
    expect(result).toMatchObject({ status: "ok", data: { price: 9 }, diagnostics: { collected_at: "always" } });
    expect(Object.keys(result.diagnostics!)).toEqual(["collected_at"]);
  });

  it("a visual score is made only when asked for, and its cost is part of the call's", async () => {
    const vision = vi.fn(scores);
    expect(await read({ _openStagehand: opened(), _callVision: vision })).not.toHaveProperty("diagnostics");
    expect(vision).not.toHaveBeenCalled();
    const result = await read({ _openStagehand: opened(), _callVision: vision, visualScoring: "auto" });
    expect(vision).toHaveBeenCalledTimes(1);
    expect(result.diagnostics!.visual!.cost_usd).toBeCloseTo(0.002, 10);
    expect(result.cost_usd).toBeCloseTo(0.002, 10);
  });

  it("no model is asked to score a page of which there is no screenshot", async () => {
    const vision = vi.fn(scores);
    const result = await read({
      _openStagehand: opened({}, { screenshot: async () => { throw new Error("no frame came"); } }),
      _callVision: vision, visualScoring: "eager",
    });
    expect(vision).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "ok", data: { price: 9 }, screenshot: null, cost_usd: 0 });
    expect(result.diagnostics!.visual).toMatchObject({ scored: false, skip_reason: "no_screenshot" });
  });
});

describe("a page read for the calling AI", () => {
  const layout = { viewport_width: 1280, viewport_height: 800, content_width: 1500, content_height: 900, horizontal_overflow: true, overflow_px: 220, offenders: [] };
  async function ask(seen: Record<string, unknown> = {}, over: Partial<ExtractOptions> = {}) {
    const file = path.join(home, "page.png");
    fs.writeFileSync(file, picture);
    const _see = async (opts: { _read?: (p: unknown) => Promise<void> }) => {
      await opts._read?.({});
      return {
        status: "ok", url_input: "https://shop.example/", url_final: "https://shop.example/", title: "Shop",
        loaded_at: new Date().toISOString(), screenshot: { path: file, sha256: "0" }, dom: null, console: null, cost_usd: 0, ...seen,
      };
    };
    return requestExtract({ url: "https://shop.example/", artifactsRoot: path.join(home, "out"), _see: _see as never, ...over });
  }

  it("that is one very long line is cut at the limit, and the file has all of it", async () => {
    page.text = "x".repeat(REQUEST_TEXT_MAX + 500);
    const asked = (await ask()) as JudgementRequest;
    expect(asked.page_text).toHaveLength(REQUEST_TEXT_MAX);
    expect(asked.how_to_answer).toContain(`the first ${REQUEST_TEXT_MAX} of ${REQUEST_TEXT_MAX + 500} characters`);
    expect(fs.readFileSync(asked.page_text_file!, "utf8")).toBe(page.text);
  });

  it("that was still loading, or too wide, or not the page asked for says so in the request and in the result", async () => {
    page.text = "Checking your browser";
    const page_problem = { kind: "bot_check", evidence: ["a script of a service that checks browsers"] };
    const asked = (await ask({ may_still_be_loading: true, page_problem, layout })) as JudgementRequest;
    expect(asked).toMatchObject({ may_still_be_loading: true, page_problem });
    expect(asked.how_to_answer).toMatch(/^Find what you need in page_text/);
    const { material } = openJudgement<ExtractMaterial>("extract", asked.judgement_id);
    expect(answerExtract(material, { data: { extraction: "nothing" } })).toMatchObject({ may_still_be_loading: true, page_problem, layout, data: { extraction: "nothing" } });
  });

  it("that could not be captured is an ordinary error, with or without a reason", async () => {
    page.text = "";
    const failed = await ask({ status: "ok", screenshot: null });
    expect(ExtractResultSchema.safeParse(failed).error).toBeUndefined();
    expect(failed).toMatchObject({ status: "error", engine: "caller", error: "extract: the page could not be captured", data: null });
    expect(await ask({ status: "error", error: "Could not open it." })).toMatchObject({ error: "Could not open it." });
  });

  it("is asked for in the form the request format promises", async () => {
    page.text = "Basic 9";
    expect(JudgementRequestSchema.safeParse(await ask({}, { instruction: "the price" })).error).toBeUndefined();
  });
});
