/**
 * compare, diagnose and extract judged by the AI that called them: what the
 * request gives away, which answers are refused, and what is worked out
 * from an answer. The pages are images and measurements made here.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const page = vi.hoisted(() => ({ text: "", selector: undefined as string | undefined }));
vi.mock("../src/agent/dom-summary.js", async (original) => ({
  ...(await original<object>()),
  readPageText: vi.fn(async (_page: unknown, selector?: string) => {
    page.selector = selector;
    return page.text;
  }),
}));
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, randomInt: vi.fn(() => 0) };
});
vi.mock("../src/core/llm.js", async (original) => ({
  ...(await original<object>()),
  callVision: vi.fn(async () => {
    throw new Error("a model was called");
  }),
}));

import { AnswerError } from "../src/core/judgement/answer.js";
import { openJudgement } from "../src/core/judgement/store.js";
import { callVision } from "../src/core/llm.js";
import {
  answerCompare,
  compare,
  requestCompare,
  type CompareMaterial,
  type CompareOptions,
} from "../src/core/primitives/compare.js";
import {
  answerDiagnose,
  requestDiagnose,
  type DiagnoseMaterial,
  type DiagnoseOptions,
} from "../src/core/primitives/diagnose.js";
import {
  answerExtract,
  requestExtract,
  REQUEST_TEXT_MAX,
  type ExtractMaterial,
  type ExtractOptions,
} from "../src/core/primitives/extract.js";
import {
  CompareResultSchema,
  DiagnoseResultSchema,
  ExtractResultSchema,
  JudgementRequestSchema,
  type CompareResultShape,
  type JudgementRequest,
} from "../src/core/result-schema.js";
import { compileSchema } from "../src/core/schema-problems.js";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "judgement-tools-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.mocked(crypto.randomInt).mockReset().mockImplementation((() => 0) as never);
  vi.mocked(callVision).mockClear();
});

afterEach(() => {
  expect(callVision).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AnswerError);
    return (err as AnswerError).problems;
  }
  throw new Error("the answer was accepted");
}

async function screenshot(name: string, height = 600): Promise<string> {
  const file = path.join(home, `${name}.png`);
  await sharp({ create: { width: 800, height, channels: 3, background: { r: 240, g: 240, b: 240 } } }).png().toFile(file);
  return file;
}

const accepted = (asked: unknown): JudgementRequest => {
  expect(JudgementRequestSchema.safeParse(asked).error).toBeUndefined();
  expect(() => compileSchema((asked as JudgementRequest).answer_format)).not.toThrow();
  return asked as JudgementRequest;
};

describe("compare", () => {
  async function request(opts: Partial<CompareOptions> = {}): Promise<{ asked: JudgementRequest; material: CompareMaterial }> {
    const asked = accepted(
      await requestCompare({
        a: { capture: { url_final: "https://old.example/", title: "Old shop", screenshot_path: await screenshot("a") } },
        b: { capture: { url_final: "https://new.example/", title: "New shop", screenshot_path: await screenshot("b") } },
        ...opts,
      }),
    );
    return { asked, material: openJudgement<CompareMaterial>("compare", asked.judgement_id).material };
  }

  /** Every criterion scored: `first` for the page shown first, `second` for the other. */
  const scores = (asked: JudgementRequest, first: number, second: number): Array<Record<string, unknown>> =>
    asked.criteria.map((c) => ({ criterion_id: c.id, score_first: first, score_second: second, rationale: "The first page is tidier." }));

  it("shows both pages without saying which is which", async () => {
    const { asked } = await request();
    expect(asked.images.map((i) => i.page)).toEqual(["first", "second"]);
    const { artifacts_dir, judgement_id, ...told } = asked;
    expect(artifacts_dir).toBeTruthy();
    expect(judgement_id).toBeTruthy();
    const text = JSON.stringify(told).replaceAll(artifacts_dir, "");
    for (const giveaway of ["old.example", "new.example", "Old shop", "New shop", "side_a", '"a"', '"b"']) {
      expect(text, giveaway).not.toContain(giveaway);
    }
    expect(asked.how_to_answer).toContain("in an order picked at random");
  });

  it.each([
    [0, "a"],
    [1, "b"],
  ] as const)("gives the scores back to the sides they belong to (draw %i)", async (draw, first) => {
    vi.mocked(crypto.randomInt).mockImplementation((() => draw) as never);
    const { asked, material } = await request();
    expect(material.first).toBe(first);
    const result = answerCompare(material, { per_criterion: scores(asked, 9, 4), overall_winner: "first", summary: "Tidier." });
    expect(CompareResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({
      status: "ok",
      mode: "single_pass",
      model: "caller",
      cost_usd: 0,
      first_side: first,
      overall_winner: first,
      summary: "Tidier.",
      side_a: { url_final: "https://old.example/", title: "Old shop" },
      side_b: { url_final: "https://new.example/", title: "New shop" },
    });
    expect(result.per_criterion).toHaveLength(asked.criteria.length);
    for (const v of result.per_criterion) {
      expect(v).toMatchObject({ winner: first, [`score_${first}`]: 9, [`score_${first === "a" ? "b" : "a"}`]: 4 });
    }
    expect(JSON.parse(fs.readFileSync(path.join(result.artifacts_dir, "compare.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(result)));
  });

  it("names the side that won more criteria, and says when the answer named another", async () => {
    const { asked, material } = await request();
    const per_criterion = scores(asked, 5, 5);
    per_criterion.slice(0, 5).forEach((e) => (e.score_second = 8));
    per_criterion[5]!.score_first = 9;
    const answered = (overall_winner?: string, summary?: string) => answerCompare(material, { per_criterion, overall_winner, summary });
    expect(answered("first", "Close.")).toMatchObject({
      overall_winner: "b",
      summary: "Close. The answer named a the overall winner, but b won more criteria (5 to 1).",
    });
    expect(answered("tie")).toMatchObject({
      overall_winner: "b",
      summary: "The answer called it a tie, but b won more criteria (5 to 1).",
    });
    expect(answered("second", "Close.")).toMatchObject({ overall_winner: "b", summary: "Close." });
    expect(answered()).toMatchObject({ overall_winner: "b", summary: null });
  });

  it("follows the answer when both sides won as many, and is a tie when it says nothing", async () => {
    const { asked, material } = await request();
    const per_criterion = scores(asked, 5, 5);
    per_criterion[0]!.score_first = 8;
    per_criterion[1]!.score_second = 8;
    expect(answerCompare(material, { per_criterion, overall_winner: "second", summary: "" })).toMatchObject({ overall_winner: "b", summary: null });
    expect(answerCompare(material, { per_criterion }).overall_winner).toBe("tie");
  });

  it("works out a model's overall winner the same way", async () => {
    const { asked, material } = await request({ rubrics: ["aesthetic"] });
    const { a, b } = { a: material.sides.a, b: material.sides.b };
    const per_criterion = asked.criteria.map((c, i) => ({
      criterion_id: c.id,
      score_a: i === 0 ? 9 : 4,
      score_b: i === 0 ? 4 : 9,
      winner: i === 0 ? "a" : "b",
      rationale: "Seen.",
    }));
    const result = await compare({
      a: { capture: { url_final: a.url_final, title: a.title, screenshot_path: a.screenshot!.path } },
      b: { capture: { url_final: b.url_final, title: b.title, screenshot_path: b.screenshot!.path } },
      rubrics: ["aesthetic"],
      mode: "fast",
      _callVision: (async () => ({
        text: JSON.stringify({ per_criterion, overall_winner: "a", summary: "A is better." }),
        costUsd: 0.01,
        inputTokens: 1,
        outputTokens: 1,
      })) as never,
    });
    expect(result.overall_winner).toBe("b");
    expect(result.summary).toBe(`A is better. The model named a the overall winner, but b won more criteria (${asked.criteria.length - 1} to 1).`);
    expect(result.first_side).toBeUndefined();
  });

  it("lists what could not be told, and counts it for neither side", async () => {
    const { asked, material } = await request({ rubrics: ["dark_pattern"] });
    const open = asked.criteria.find((c) => c.may_answer_cannot_tell)!;
    const per_criterion = scores(asked, 9, 4).map((e) =>
      e.criterion_id === open.id ? { criterion_id: open.id, cannot_tell: true, rationale: "Needs a second visit." } : e,
    );
    const result = answerCompare(material, { per_criterion });
    expect(CompareResultSchema.safeParse(result).error).toBeUndefined();
    expect(result.not_scored).toEqual([{ criterion_id: open.id, reason: "Needs a second visit." }]);
    expect(result.per_criterion.map((v) => v.criterion_id)).not.toContain(open.id);
  });

  it("refuses an answer with a page not scored, a score past 10 and an unknown winner, all named", async () => {
    const { asked, material } = await request();
    const per_criterion = scores(asked, 9, 4);
    delete per_criterion[0]!.score_second;
    per_criterion[1]!.score_first = 11;
    const left = per_criterion.pop()!;
    const problems = problemsOf(() => answerCompare(material, { per_criterion, overall_winner: "a" })).join("\n");
    for (const part of ["score_second", "11", String(left.criterion_id), "overall_winner"]) expect(problems).toContain(part);
    expect(fs.existsSync(path.join(asked.artifacts_dir, "compare.json"))).toBe(false);
  });

  it("is an ordinary error result when one page cannot be captured", async () => {
    const result = (await requestCompare({
      a: { capture: { url_final: "https://old.example/", title: "Old", screenshot_path: await screenshot("a") } },
      b: { capture: { url_final: "https://new.example/", title: "New", screenshot_path: path.join(home, "gone.png") } },
    })) as CompareResultShape;
    expect(CompareResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "error", model: "caller", mode: "single_pass", per_criterion: [] });
    expect(fs.existsSync(path.join(home, "judgements"))).toBe(false);
    // The other page's image was finished before the reply, not behind it.
    expect(fs.existsSync(path.join(result.artifacts_dir, "first-part-1.jpg"))).toBe(true);
  });
});

describe("diagnose", () => {
  const measured = {
    collected_at: "always" as const,
    network: {
      request_count: 1,
      failure_count: 1,
      total_transfer_bytes: 0,
      requests: [],
      failures: [{ url: "https://shop.example/app.js", method: "GET", resource_type: "script", error_text: "net::ERR_FAILED" }],
    },
  };

  async function request(over: Partial<DiagnoseOptions> = {}): Promise<{ asked: JudgementRequest; material: DiagnoseMaterial }> {
    const file = await screenshot("page");
    const _see = vi.fn(async () => ({
      status: "ok",
      url_input: "https://shop.example/",
      url_final: "https://shop.example/",
      title: "Shop",
      loaded_at: new Date().toISOString(),
      screenshot: { path: file, sha256: "0" },
      dom: null,
      console: null,
      cost_usd: 0,
      diagnostics: measured,
    }));
    const asked = accepted(await requestDiagnose({ url: "https://shop.example/", _see: _see as never, ...over }));
    return { asked, material: openJudgement<DiagnoseMaterial>("diagnose", asked.judgement_id).material };
  }

  const finding = (over: Record<string, unknown> = {}) => ({
    severity: "high",
    dimension: "whitebox",
    title: "The script fails",
    description: "app.js does not load.",
    recommendation: "Fix the server.",
    evidence_refs: [{ path: "/diagnostics/network/failure_count", value: 1 }],
    ...over,
  });
  const answer = (asked: JudgementRequest, findings: unknown[], score = 7) => ({
    executive_summary: "The script does not load.",
    visual_verdicts: asked.criteria.map((c) => ({ criterion_id: c.id, score, rationale: "Seen." })),
    findings,
  });

  it("gives the measurements to read, and makes the report of the answer", async () => {
    const { asked, material } = await request();
    expect(asked.measurements).toContain("https://shop.example/app.js");
    const result = answerDiagnose(material, answer(asked, [finding()]));
    expect(DiagnoseResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({
      status: "ok",
      model: "caller",
      cost_usd: 0,
      executive_summary: "The script does not load.",
      findings: [{ title: "The script fails", severity: "high", evidence_refs: [{ path: "/diagnostics/network/failure_count", value: "1" }] }],
      diagnostics: { visual: { model: "caller", scored: true, overall_score: 7 } },
    });
    expect(result.overall_health_score).toBeLessThan(100);
    expect(result.dropped_findings).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(path.join(result.artifacts_dir, "diagnose.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(result)));
  });

  it("leaves out a finding that cites nothing measured, and says so", async () => {
    const { asked, material } = await request();
    const result = answerDiagnose(
      material,
      answer(asked, [finding(), finding({ title: "Contrast", evidence_refs: [{ path: "/diagnostics/accessibility/contrast" }] })]),
    );
    expect(result.findings.map((f) => f.title)).toEqual(["The script fails"]);
    expect(result.dropped_findings).toEqual([
      { title: "Contrast", reason: "it is high but its evidence_refs name no path that was measured or scored." },
    ]);
  });

  it("refuses an answer all of whose findings would be left out: the page would look healthy", async () => {
    const { asked, material } = await request();
    expect(problemsOf(() => answerDiagnose(material, answer(asked, [finding({ evidence_refs: [] })])))).toEqual([
      '"The script fails" cannot be used: it is high but its evidence_refs name no path that was measured or scored.',
    ]);
    expect(fs.existsSync(path.join(asked.artifacts_dir, "diagnose.json"))).toBe(false);
    // A page with nothing wrong is an answer.
    expect(answerDiagnose(material, answer(asked, [])).findings).toEqual([]);
  });

  it("takes a score the caller gave as evidence for how the page looks", async () => {
    const { asked, material } = await request();
    const id = asked.criteria[0]!.id;
    const looks = finding({ dimension: "visual", title: "Cramped", evidence_refs: [{ path: `/diagnostics/visual/verdicts/${id}` }] });
    const result = answerDiagnose(material, answer(asked, [looks], 3));
    expect(result.findings.map((f) => f.title)).toEqual(["Cramped"]);
    expect(result.dropped_findings).toBeUndefined();
  });

  it("does not count what could not be told in the visual score", async () => {
    const { asked, material } = await request({ visualRubrics: ["dark_pattern"] });
    const open = asked.criteria.find((c) => c.may_answer_cannot_tell)!;
    const given = answer(asked, [finding()], 10);
    given.visual_verdicts = given.visual_verdicts.map((v) =>
      v.criterion_id === open.id ? ({ criterion_id: open.id, cannot_tell: true, rationale: "Needs a second visit." } as never) : v,
    );
    const visual = answerDiagnose(material, given).diagnostics!.visual!;
    expect(visual.overall_score).toBe(10);
    expect(visual.not_scored).toEqual([{ criterion_id: open.id, reason: "Needs a second visit." }]);
    expect(visual.verdicts).toHaveLength(asked.criteria.length - 1);
  });

  it("is an ordinary error result when the page cannot be captured", async () => {
    const _see = vi.fn(async () => ({ status: "error", error: "Could not open it.", url_final: "", title: "", screenshot: null, cost_usd: 0 }));
    const result = await requestDiagnose({ url: "https://shop.example/", _see: _see as never });
    expect(DiagnoseResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "error", error: "Could not open it.", model: "caller", overall_health_score: null });
  });
});

describe("extract", () => {
  const schema = {
    type: "object",
    properties: {
      plans: {
        type: "array",
        items: { type: "object", properties: { name: { type: "string" }, price: { type: "number" } }, required: ["name", "price"] },
      },
    },
    required: ["plans"],
  } as const;

  async function request(over: Partial<ExtractOptions> = {}): Promise<{ asked: JudgementRequest; material: ExtractMaterial }> {
    const file = await screenshot("page");
    const _see = vi.fn(async (opts: { _read?: (p: unknown) => Promise<void> }) => {
      await opts._read?.({});
      return {
        status: "ok",
        url_input: "https://shop.example/pricing",
        url_final: "https://shop.example/pricing",
        title: "Pricing",
        loaded_at: new Date().toISOString(),
        screenshot: { path: file, sha256: "0" },
        dom: { interactive_count: 0, headings: [], summary: "" },
        console: { errors_count: 0, errors: [] },
        cost_usd: 0,
      };
    });
    const asked = accepted(
      await requestExtract({ url: "https://shop.example/pricing", schema: schema as never, _see: _see as never, ...over }),
    );
    return { asked, material: openJudgement<ExtractMaterial>("extract", asked.judgement_id).material };
  }

  beforeEach(() => {
    page.text = "Basic 9\nPro 29";
  });

  it("gives the page's text and the schema, and saves data that fits it", async () => {
    const { asked, material } = await request({ instruction: "every plan", selector: "#plans" });
    expect(asked.page_text).toBe("Basic 9\nPro 29");
    expect(asked.page_text_file).toBeUndefined();
    expect(page.selector).toBe("#plans");
    expect(asked.instruction).toBe("every plan");
    expect(asked.answer_format).toMatchObject({ required: ["data"], properties: { data: schema } });

    const data = { plans: [{ name: "Basic", price: 9 }, { name: "Pro", price: 29 }] };
    const result = answerExtract(material, { data });
    expect(ExtractResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "ok", engine: "caller", cost_usd: 0, data, instruction_used: "every plan", selector_used: "#plans" });
    expect(JSON.parse(fs.readFileSync(path.join(result.artifacts_dir, "data.json"), "utf8"))).toEqual(data);
  });

  it("refuses data that does not fit, naming each place, and saves nothing", async () => {
    const { asked, material } = await request();
    const problems = problemsOf(() => answerExtract(material, { data: { plans: [{ name: "Basic", price: "9" }, { price: 29 }] } }));
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/data\.plans\[0\]\.price/);
    expect(problems[1]).toMatch(/data\.plans\[1\]\.name/);
    expect(problemsOf(() => answerExtract(material, { plans: [] })).join()).toContain("data");
    expect(fs.existsSync(path.join(asked.artifacts_dir, "data.json"))).toBe(false);
  });

  it("asks for free text when the call gave no schema", async () => {
    const { asked, material } = await request({ schema: undefined, instruction: "the cheapest plan" });
    expect(asked.answer_format).toMatchObject({ properties: { data: { required: ["extraction"] } } });
    expect(answerExtract(material, { data: { extraction: "Basic" } }).data).toEqual({ extraction: "Basic" });
  });

  it("puts a long text in a file and gives its start, cut after a line", async () => {
    page.text = Array.from({ length: 4000 }, (_, i) => `Row ${i}`).join("\n");
    expect(page.text.length).toBeGreaterThan(REQUEST_TEXT_MAX);
    const { asked } = await request();
    expect(asked.page_text!.length).toBeLessThanOrEqual(REQUEST_TEXT_MAX);
    expect(page.text.startsWith(`${asked.page_text!}\n`)).toBe(true);
    expect(asked.page_text_file).toBe(path.join(asked.artifacts_dir, "page-text.txt"));
    expect(fs.readFileSync(asked.page_text_file!, "utf8")).toBe(page.text);
    expect(asked.how_to_answer).toContain(`the first ${asked.page_text!.length} of ${page.text.length} characters; page_text_file has all`);
  });

  it("is an ordinary error result for a schema it cannot use, before the page is opened", async () => {
    const _see = vi.fn();
    const result = await requestExtract({ url: "https://shop.example/", schema: { type: "object", oneOf: [] } as never, _see: _see as never });
    expect(ExtractResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "error", engine: "caller", error: expect.stringContaining('"oneOf"') });
    expect(_see).not.toHaveBeenCalled();
  });
});
