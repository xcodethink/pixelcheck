/**
 * Reviews judged by the AI that called the tool: what the first call keeps,
 * which answers the second accepts, and the result it makes of them.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

import { AnswerError } from "../src/core/judgement/answer.js";
import { whoJudges } from "../src/core/judgement/request.js";
import {
  answeredJudgement,
  JudgementError,
  JUDGEMENT_TTL_MS,
  openJudgement,
  recordAnswer,
  saveJudgement,
} from "../src/core/judgement/store.js";
import { answerJudge, judge, requestJudge, type JudgeMaterial, type JudgeOptions } from "../src/core/primitives/judge.js";
import { buildVisualScoring } from "../src/core/visual-collector.js";
import { DARK_PATTERN_CRITERIA } from "../src/core/critics/dark-pattern.js";
import {
  JudgementRequestSchema,
  JudgeResultSchema,
  type JudgementRequest,
  type JudgeResultShape,
} from "../src/core/result-schema.js";
import { compileSchema } from "../src/core/schema-problems.js";

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "judgement-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  vi.stubEnv("ANTHROPIC_API_KEY", "");
  vi.stubEnv("PIXELCHECK_JUDGE_BY", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const errorOf = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (err) {
    return err as Error;
  }
  throw new Error("nothing was thrown");
};

describe("who judges", () => {
  it("is the model when there is a key and the caller when there is none", () => {
    expect(whoJudges(undefined)).toBe("caller");
    expect(whoJudges("auto")).toBe("caller");
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
    expect(whoJudges(undefined)).toBe("model");
    expect(whoJudges("auto")).toBe("model");
  });

  it("follows the setting, and the call's argument before it", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
    vi.stubEnv("PIXELCHECK_JUDGE_BY", "caller");
    expect(whoJudges(undefined)).toBe("caller");
    expect(whoJudges("model")).toBe("model");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    vi.stubEnv("PIXELCHECK_JUDGE_BY", "model");
    expect(whoJudges("auto")).toBe("model");
    expect(whoJudges("caller")).toBe("caller");
  });
});

describe("the stored judgements", () => {
  it("are private files named by a random id", () => {
    const { id } = saveJudgement("judge", { images: [] });
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    const file = path.join(home, "judgements", `${id}.json`);
    expect(openJudgement("judge", id).material).toEqual({ images: [] });
    if (process.platform !== "win32") {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
    }
  });

  it("are not found by anything but such an id", () => {
    fs.writeFileSync(path.join(home, "x.json"), JSON.stringify({ kind: "judge", material: "private" }));
    for (const id of ["../x", "../../x", "", "9F2C4A1BE07D3355", "9f2c4a1be07d3355/../../x", `${"0".repeat(16)}\n`, 7, null, undefined]) {
      const err = errorOf(() => openJudgement("judge", id));
      expect(err, String(id)).toBeInstanceOf(JudgementError);
      expect(err.message).toContain("16 characters (0-9, a-f)");
      expect(errorOf(() => answeredJudgement("judge", id)).message).toBe(err.message);
    }
  });

  it("say what to do about an unknown id, and about one of another tool", () => {
    expect(errorOf(() => openJudgement("judge", "0123456789abcdef")).message).toBe(
      "There is no judgement 0123456789abcdef. Call judge without judgement_id to start a new one.",
    );
    const { id } = saveJudgement("compare", {});
    expect(errorOf(() => openJudgement("judge", id)).message).toBe(
      `Judgement ${id} came from compare: call compare with it, not judge.`,
    );
  });

  it("can be answered for 24 hours", () => {
    const start = new Date("2026-01-01T00:00:00.000Z");
    const { id, expires_at } = saveJudgement("judge", {}, start);
    expect(expires_at).toBe("2026-01-02T00:00:00.000Z");
    openJudgement("judge", id, new Date(start.getTime() + JUDGEMENT_TTL_MS - 1));
    expect(errorOf(() => openJudgement("judge", id, new Date(start.getTime() + JUDGEMENT_TTL_MS))).message).toMatch(
      /expired at 2026-01-02T00:00:00\.000Z.*Call judge without judgement_id/,
    );
  });

  it("keep the first answer, also after they expired", () => {
    const { id } = saveJudgement("judge", {}, new Date(Date.now() - 2 * JUDGEMENT_TTL_MS));
    expect(answeredJudgement("judge", id)).toBeUndefined();
    expect(recordAnswer(id, { n: 1 })).toBe(true);
    expect(recordAnswer(id, { n: 2 })).toBe(false);
    expect(answeredJudgement("judge", id)?.result).toEqual({ n: 1 });
    expect(fs.readdirSync(path.join(home, "judgements")).sort()).toEqual([`${id}.answer.json`, `${id}.json`]);
  });
});

/** A capture of a page `height` pixels tall. */
async function capture(height = 600): Promise<NonNullable<JudgeOptions["capture"]>> {
  const file = path.join(home, `page-${height}.png`);
  await sharp({ create: { width: 800, height, channels: 3, background: { r: 240, g: 240, b: 240 } } }).png().toFile(file);
  return { url_final: "https://shop.example/", title: "Shop", screenshot_path: file };
}

const noModel = vi.fn(async () => {
  throw new Error("a model was called");
});

async function request(opts: Partial<JudgeOptions> = {}): Promise<{ asked: JudgementRequest; material: JudgeMaterial }> {
  const asked = (await requestJudge({ capture: await capture(), _callVision: noModel, ...opts })) as JudgementRequest;
  expect(asked.status).toBe("awaiting_judgement");
  return { asked, material: openJudgement<JudgeMaterial>("judge", asked.judgement_id).material };
}

const verdictsFor = (asked: JudgementRequest, score = 8): Array<Record<string, unknown>> =>
  asked.criteria.map((c) => ({ criterion_id: c.id, score, rationale: `Saw ${c.id}.` }));

describe("a judge request", () => {
  it("holds the criteria, the images and the format of the answer, and calls no model", async () => {
    const { asked } = await request({ capture: await capture(3000) });
    expect(JudgementRequestSchema.safeParse(asked).error).toBeUndefined();
    expect(asked).toMatchObject({ schema: "JudgementRequest", kind: "judge", url_final: "https://shop.example/", cost_usd: 0 });
    expect(asked.criteria).toHaveLength(8);
    expect(asked.images.length).toBeGreaterThan(1);
    expect(asked.images.map((i) => i.part)).toEqual(asked.images.map((_, i) => i + 1));
    expect(asked.images[0]!.y).toBe(0);
    const last = asked.images.at(-1)!;
    expect(last.y + last.height).toBe(3000);
    for (const image of asked.images) {
      expect((await sharp(image.path).metadata()).format).toBe("jpeg");
      expect(image.of).toBe(asked.images.length);
    }
    expect(asked.how_to_answer).toContain(`Look at all ${asked.images.length} images`);
    expect(() => compileSchema(asked.answer_format)).not.toThrow();
    expect(noModel).not.toHaveBeenCalled();
  });

  it("marks the four dark patterns one picture often cannot decide", async () => {
    const { asked } = await request({ rubrics: ["dark_pattern"] });
    expect(asked.criteria.filter((c) => c.may_answer_cannot_tell).map((c) => c.id).sort()).toEqual(
      ["bait_and_switch", "forced_continuity", "nagging", "obstruction"],
    );
    expect(DARK_PATTERN_CRITERIA.map((c) => c.id)).toEqual(asked.criteria.map((c) => c.id));
    expect(asked.how_to_answer).toContain("cannot_tell");
    expect((await request()).asked.how_to_answer).not.toContain("cannot_tell");
  });

  it("does not let a custom criterion with such a name go without a score", async () => {
    const { asked } = await request({ rubrics: [], customCriteria: [{ id: "nagging", label: "Nagging", description: "Asks again." }] });
    expect(asked.criteria).toMatchObject([{ id: "nagging", may_answer_cannot_tell: false }]);
  });

  it("is an ordinary error result when the page cannot be captured", async () => {
    const see = vi.fn(async () => ({ status: "error", error: "Could not open https://shop.example/." }));
    const result = (await requestJudge({ url: "https://shop.example/", _see: see as never })) as JudgeResultShape;
    expect(JudgeResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "error", error: "Could not open https://shop.example/.", model: "caller", overall_score: null });
    expect(fs.existsSync(path.join(home, "judgements"))).toBe(false);
  });
});

describe("the answer to a judge request", () => {
  it("gives the result a model's answer would give", async () => {
    const { asked, material } = await request();
    const verdicts = verdictsFor(asked);
    verdicts[0]!.score = 4;
    const finding = { severity: "high", criterion_id: asked.criteria[0]!.id, description: "Cut off.", recommendation: "Widen it." };
    const answer = { verdicts, findings: [finding], summary: "Fine but for one." };
    const result = answerJudge(material, answer);
    expect(JudgeResultSchema.safeParse(result).error).toBeUndefined();
    expect(result).toMatchObject({ status: "ok", model: "caller", cost_usd: 0, overall_score: 7.5, summary: "Fine but for one." });
    expect(result.not_scored).toBeUndefined();

    const byModel = await judge({
      capture: await capture(),
      cache: false,
      _callVision: async () => ({ text: JSON.stringify(answer), costUsd: 0.01, inputTokens: 1, outputTokens: 1 }) as never,
    });
    const same = ({ rubrics, criteria, verdicts: v, findings, overall_score, summary, title, url_final }: JudgeResultShape) => ({
      rubrics, criteria, v, findings, overall_score, summary, title, url_final,
    });
    expect(JSON.parse(JSON.stringify(same(result)))).toEqual(JSON.parse(JSON.stringify(same(byModel))));
    expect(JSON.parse(fs.readFileSync(path.join(result.artifacts_dir, "judge.json"), "utf8"))).toEqual(JSON.parse(JSON.stringify(result)));
  });

  it("is also read from JSON text, and may have fields it was not asked for", async () => {
    const { asked, material } = await request();
    const answer = { verdicts: verdictsFor(asked).map((v) => ({ ...v, confidence: "high" })), notes: "none" };
    expect(answerJudge(material, JSON.stringify(answer)).overall_score).toBe(8);
  });

  it("averages the criteria that could be told and lists the others", async () => {
    const { asked, material } = await request({ rubrics: ["dark_pattern"] });
    const verdicts = verdictsFor(asked, 9).map((v) =>
      v.criterion_id === "obstruction" ? { criterion_id: "obstruction", cannot_tell: true, rationale: "The cancel page is not shown." } : v,
    );
    const result = answerJudge(material, { verdicts });
    expect(result.overall_score).toBe(9);
    expect(result.verdicts).toHaveLength(11);
    expect(result.not_scored).toEqual([{ criterion_id: "obstruction", reason: "The cancel page is not shown." }]);
    expect(result.summary).toBe("Not scored: obstruction.");
    expect(result.diagnostics?.visual).toMatchObject({ scored: true, overall_score: 9 });
  });

  it("names the worst dark patterns next to the average, which hides them", async () => {
    const { asked, material } = await request({ rubrics: ["dark_pattern"] });
    const scores: Record<string, number> = { preselected_options: 0, hidden_costs: 3, misdirection: 5 };
    const verdicts = verdictsFor(asked, 10).map((v) => ({ ...v, score: scores[String(v.criterion_id)] ?? 10 }));
    const result = answerJudge(material, { verdicts, summary: "One box is ticked." });
    expect(result.overall_score).toBe(8.17);
    expect(result.summary).toBe(
      "The overall score is an average and does not show how bad the worst is: preselected_options 0, hidden_costs 3 of 10. One box is ticked.",
    );
    expect(result.diagnostics?.visual).toMatchObject({ summary: result.summary });
  });

  it("is refused with every problem named, and changes nothing", async () => {
    const { asked, material } = await request({ rubrics: ["dark_pattern"] });
    const verdicts = verdictsFor(asked);
    verdicts[0]!.score = 11; // forced_continuity
    verdicts[1] = { criterion_id: "hidden_costs", cannot_tell: true, rationale: "Not shown." };
    delete verdicts[2]!.score;
    verdicts[3]!.rationale = "";
    verdicts.pop();
    verdicts.push({ criterion_id: "made_up", score: 5, rationale: "x" }, { ...verdicts[4]! });
    const before = fs.readdirSync(material.subject.artifacts_dir).sort();

    const err = errorOf(() => answerJudge(material, { verdicts }));
    expect(err).toBeInstanceOf(AnswerError);
    const { problems } = err as AnswerError;
    expect(problems).toEqual(
      expect.arrayContaining([
        "`verdicts[0].score` must be at most 10, not 11.",
        "`verdicts[1]`: `hidden_costs` needs a score; only a criterion with may_answer_cannot_tell can go without.",
        "`verdicts[2].score` is missing: `preselected_options` needs a score from 0 to 10.",
        "`verdicts[3].rationale` must not be empty.",
        "`verdicts[12]` scores `confirmshaming` a second time.",
        "`verdicts` has no entry for `nagging`.",
      ]),
    );
    expect(problems.some((p) => p.startsWith("`verdicts[11].criterion_id` must be one of"))).toBe(true);
    expect(problems).toHaveLength(7);
    expect(err.message).toMatch(/^The answer was not used, and nothing was saved\. Correct these and call judge again with the same judgement_id:\n- /);
    expect(fs.readdirSync(material.subject.artifacts_dir).sort()).toEqual(before);

    // The corrected answer to the same judgement is accepted.
    expect(answerJudge(material, { verdicts: verdictsFor(asked) }).status).toBe("ok");
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a list", []],
    ["text", "all good"],
    ["an empty object", {}],
    ["verdicts that are not a list", { verdicts: "8/10" }],
    ["verdicts that are not objects", { verdicts: [8, null, "x"] }],
  ])("is refused when it is %s", async (_what, answer) => {
    const { material } = await request();
    expect(errorOf(() => answerJudge(material, answer))).toBeInstanceOf(AnswerError);
  });

  it("names at most 20 problems and counts the rest", () => {
    const err = new AnswerError("judge", Array.from({ length: 25 }, (_, i) => `problem ${i}`));
    expect(err.message.split("\n- ")).toHaveLength(22);
    expect(err.message).toMatch(/- and 5 more\.$/);
  });
});

describe("the visual scoring", () => {
  it("does not say it scored when no verdict could be used", () => {
    const args = { criteria: DARK_PATTERN_CRITERIA, rubrics: ["dark_pattern" as const], model: "m", durationMs: 1 };
    const verdict = { criterion_id: "nagging", score: 3, rationale: "", evidence: [] };
    const raw = { findings: [], summary: null, costUsd: 0.01 };
    expect(buildVisualScoring({ ...args, raw: { ...raw, verdicts: [] } })).toMatchObject({ scored: false, skip_reason: "vision_error", cost_usd: 0.01 });
    expect(buildVisualScoring({ ...args, raw: { ...raw, verdicts: [{ ...verdict, criterion_id: "unknown" }] } }).scored).toBe(false);
    const scored = buildVisualScoring({ ...args, raw: { ...raw, verdicts: [verdict] } });
    expect(scored.scored).toBe(true);
    expect(scored.skip_reason).toBeUndefined();
  });
});
