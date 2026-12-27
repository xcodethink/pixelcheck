/**
 * Tests for the `judge` primitive.
 *
 * Layers:
 *   1. resolveCriteria — rubric assembly logic, dedupe, errors.
 *   2. Prompt construction — system + user prompt embed every criterion id.
 *   3. parseJudgeRawJson — defensive coercion of raw model output.
 *   4. Primitive seam tests — `_see` + `_callVision` stubs cover schema
 *      field plumbing, error paths, capture re-use, artifacts isolation,
 *      cost accounting, sidecar JSON write.
 *   5. Real Chromium integration test — end-to-end against the fixture
 *      site with a stub vision call (no real LLM credit spend). It is in
 *      tests/integration/primitives-real-browser.test.ts, which runs in the
 *      integration suite where CI installs a browser.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  judge,
  resolveCriteria,
  buildJudgeSystemPrompt,
  buildJudgeUserPrompt,
  parseJudgeRawJson,
  computeOverallScore,
  defaultJudgeArtifactsRoot,
  DEFAULT_JUDGE_PERSONA_ID,
  DEFAULT_JUDGE_MODEL,
} from "../../src/core/primitives/judge.js";
import type { JudgeOptions } from "../../src/core/primitives/judge.js";
import type { SeeResult } from "../../src/core/primitives/see.js";
import { AESTHETIC_CRITERIA } from "../../src/core/critics/aesthetic.js";
import { DARK_PATTERN_CRITERIA } from "../../src/core/critics/dark-pattern.js";
import { RESULT_SCHEMA_VERSION } from "../../src/core/result-schema.js";

// ─────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────

function tinyPng(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );
}

function fakeSee(args: {
  url?: string;
  screenshot_path: string;
  screenshot_buf?: Buffer;
  cost?: number;
}): typeof import("../../src/core/primitives/see.js").see {
  return async (opts) => {
    const buf = args.screenshot_buf ?? tinyPng();
    if (!fs.existsSync(args.screenshot_path)) {
      fs.mkdirSync(path.dirname(args.screenshot_path), { recursive: true });
      fs.writeFileSync(args.screenshot_path, buf);
    }
    const sha = crypto.createHash("sha256").update(buf).digest("hex");
    const finalUrl = args.url ?? opts.url;
    const result: SeeResult = {
      schema_version: RESULT_SCHEMA_VERSION,
      url_input: opts.url,
      url_final: finalUrl,
      title: "Stub page",
      loaded_at: new Date().toISOString(),
      status: "ok",
      dom: {
        interactive_count: 4,
        headings: ["h1: Stub"],
        summary: "[Headings]\nh1: Stub",
      },
      console: { errors_count: 0, errors: [] },
      screenshot: {
        path: args.screenshot_path,
        sha256: sha,
        bytes: buf.length,
        width: 1280,
        height: 800,
      },
      note: null,
      persona_id: opts.persona?.id ?? "see-default-desktop",
      artifacts_dir: opts.artifactsRoot ?? "/tmp",
      cost_usd: args.cost ?? 0,
      duration_ms: 12,
    };
    return result;
  };
}

function visionStub(text: string, costUsd = 0.005) {
  return async () => ({
    text,
    inputTokens: 100,
    outputTokens: 200,
    costUsd,
  });
}

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "judge-test-"));
});

afterEach(() => {
  try {
    fs.rmSync(workspace, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

// ─────────────────────────────────────────────────────────────
// resolveCriteria
// ─────────────────────────────────────────────────────────────

describe("judge — resolveCriteria", () => {
  it("default rubric is aesthetic", () => {
    const { criteria, rubrics } = resolveCriteria({});
    expect(rubrics).toEqual(["aesthetic"]);
    expect(criteria.length).toBe(AESTHETIC_CRITERIA.length);
    expect(criteria.every((c) => c.kind === "aesthetic")).toBe(true);
  });

  it("aesthetic + dark_pattern emits both rubrics' criteria, in order", () => {
    const { criteria, rubrics } = resolveCriteria({
      rubrics: ["aesthetic", "dark_pattern"],
    });
    expect(rubrics).toEqual(["aesthetic", "dark_pattern"]);
    expect(criteria.length).toBe(
      AESTHETIC_CRITERIA.length + DARK_PATTERN_CRITERIA.length,
    );
    // First N are aesthetic, then dark_pattern
    expect(criteria[0]!.kind).toBe("aesthetic");
    expect(criteria[AESTHETIC_CRITERIA.length]!.kind).toBe("dark_pattern");
  });

  it("dedupes repeated rubrics in input", () => {
    const { rubrics, criteria } = resolveCriteria({
      rubrics: ["aesthetic", "aesthetic"],
    });
    expect(rubrics).toEqual(["aesthetic"]);
    expect(criteria.length).toBe(AESTHETIC_CRITERIA.length);
  });

  it("appends custom criteria with kind=custom and adds 'custom' rubric tag", () => {
    const { rubrics, criteria } = resolveCriteria({
      rubrics: ["aesthetic"],
      customCriteria: [
        { id: "pricing_clarity", label: "Pricing clarity", description: "How clear is pricing?" },
      ],
    });
    expect(rubrics).toEqual(["aesthetic", "custom"]);
    expect(criteria[criteria.length - 1]!).toEqual({
      id: "pricing_clarity",
      label: "Pricing clarity",
      description: "How clear is pricing?",
      kind: "custom",
    });
  });

  it("dedupes criteria by id across rubrics + custom", () => {
    const { criteria } = resolveCriteria({
      rubrics: ["aesthetic"],
      customCriteria: [
        { id: "visual_hierarchy", label: "Hierarchy", description: "dup" },
      ],
    });
    // visual_hierarchy already in aesthetic — not duplicated
    const ids = criteria.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("standalone 'custom' rubric with no customCriteria errors", () => {
    expect(() => resolveCriteria({ rubrics: ["custom"] })).toThrow(
      /no criteria/,
    );
  });

  it("empty input errors (defensive — caller cannot send no rubrics + no custom)", () => {
    expect(() => resolveCriteria({ rubrics: [] })).toThrow(/no criteria/);
  });

  it("ids are stable snake_case (no spaces, no uppercase)", () => {
    for (const c of [...AESTHETIC_CRITERIA, ...DARK_PATTERN_CRITERIA]) {
      expect(c.id).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// Prompt construction
// ─────────────────────────────────────────────────────────────

describe("judge — prompts", () => {
  it("system prompt embeds every criterion id, label, and description", () => {
    const { criteria } = resolveCriteria({ rubrics: ["aesthetic"] });
    const sys = buildJudgeSystemPrompt(criteria);
    for (const c of criteria) {
      expect(sys).toContain(`id: ${c.id}`);
      expect(sys).toContain(`label: ${c.label}`);
      expect(sys).toContain(c.description);
    }
  });

  it("system prompt requires JSON output and lists severity values", () => {
    const sys = buildJudgeSystemPrompt(AESTHETIC_CRITERIA);
    expect(sys).toMatch(/Return ONLY the JSON/);
    expect(sys).toContain("critical");
    expect(sys).toContain("high");
    expect(sys).toContain("medium");
    expect(sys).toContain("low");
  });

  it("user prompt enumerates criterion ids comma-separated", () => {
    const u = buildJudgeUserPrompt(AESTHETIC_CRITERIA);
    for (const c of AESTHETIC_CRITERIA) {
      expect(u).toContain(c.id);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// parseJudgeRawJson — defensive coercion
// ─────────────────────────────────────────────────────────────

describe("judge — parseJudgeRawJson", () => {
  const criteria = AESTHETIC_CRITERIA.slice(0, 2);
  const fakeResp = {
    text: "",
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
  };

  it("drops scores outside 0..10 instead of clamping them", () => {
    // 11 or -2 is not a score on the 0–10 scale; clamping it to 10 or 0
    // would report a judgment the model did not make.
    const raw = {
      verdicts: [
        { criterion_id: "visual_hierarchy", score: 11, rationale: "hi", evidence: [] },
        { criterion_id: "typography", score: -2, rationale: "lo", evidence: [] },
      ],
      findings: [],
    };
    const out = parseJudgeRawJson(raw, criteria, fakeResp);
    expect(out.verdicts).toEqual([]);
  });

  it("drops verdicts with unknown criterion_id", () => {
    const raw = {
      verdicts: [
        { criterion_id: "not_a_real_criterion", score: 7, rationale: "x", evidence: [] },
        { criterion_id: "visual_hierarchy", score: 7, rationale: "y", evidence: [] },
      ],
      findings: [],
    };
    const out = parseJudgeRawJson(raw, criteria, fakeResp);
    expect(out.verdicts.map((v) => v.criterion_id)).toEqual(["visual_hierarchy"]);
  });

  it("drops findings with unknown severity", () => {
    const raw = {
      verdicts: [],
      findings: [
        { severity: "fatal", criterion_id: null, description: "x", recommendation: "y" },
        { severity: "high", criterion_id: null, description: "ok", recommendation: "ok" },
      ],
    };
    const out = parseJudgeRawJson(raw, criteria, fakeResp);
    expect(out.findings.length).toBe(1);
    expect(out.findings[0]!.severity).toBe("high");
  });

  it("normalises unknown criterion_id on a finding to null (cross-cutting)", () => {
    const raw = {
      verdicts: [],
      findings: [
        { severity: "low", criterion_id: "ghost", description: "x", recommendation: "y" },
      ],
    };
    const out = parseJudgeRawJson(raw, criteria, fakeResp);
    expect(out.findings[0]!.criterion_id).toBeNull();
  });

  it("treats malformed input as empty verdicts/findings + null summary", () => {
    const out = parseJudgeRawJson("not json at all", criteria, fakeResp);
    expect(out.verdicts).toEqual([]);
    expect(out.findings).toEqual([]);
    expect(out.summary).toBeNull();
  });

  it("preserves summary string when present", () => {
    const raw = {
      verdicts: [],
      findings: [],
      summary: "Strong polish but obstruction lowers trust.",
    };
    const out = parseJudgeRawJson(raw, criteria, fakeResp);
    expect(out.summary).toBe("Strong polish but obstruction lowers trust.");
  });
});

// ─────────────────────────────────────────────────────────────
// computeOverallScore
// ─────────────────────────────────────────────────────────────

describe("judge — computeOverallScore", () => {
  it("returns null when no verdicts", () => {
    expect(computeOverallScore([])).toBeNull();
  });
  it("returns mean rounded to 2dp", () => {
    const v = [
      { criterion_id: "a", score: 7, rationale: "", evidence: [] },
      { criterion_id: "b", score: 8, rationale: "", evidence: [] },
      { criterion_id: "c", score: 6.7, rationale: "", evidence: [] },
    ];
    expect(computeOverallScore(v)).toBeCloseTo(7.23, 2);
  });

  it("does not let a missing verdict inflate the score", () => {
    // 3 criteria were expected, but the model only returned 2 (both high).
    // Averaging over the 2 present would read 8.0, and counting the omitted
    // criterion as 0 would read 5.33; neither is a judgment of the page, so
    // there is no overall score.
    const v = [
      { criterion_id: "a", score: 8, rationale: "", evidence: [] },
      { criterion_id: "b", score: 8, rationale: "", evidence: [] },
    ];
    expect(computeOverallScore(v)).toBeCloseTo(8.0, 2); // legacy (no count)
    expect(computeOverallScore(v, 3)).toBeNull(); // one criterion not scored
  });

  it("never divides by less than the verdicts present", () => {
    const v = [
      { criterion_id: "a", score: 6, rationale: "", evidence: [] },
      { criterion_id: "b", score: 8, rationale: "", evidence: [] },
    ];
    // A bogus tiny criteriaCount must not over-inflate by shrinking denom.
    expect(computeOverallScore(v, 1)).toBeCloseTo(7.0, 2);
  });
});

// ─────────────────────────────────────────────────────────────
// Primitive — seam tests
// ─────────────────────────────────────────────────────────────

describe("judge — schema field plumbing via _see + _callVision", () => {
  it("populates url, title, dom, console, screenshot from upstream see", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const mockJson = JSON.stringify({
      verdicts: AESTHETIC_CRITERIA.map((c) => ({
        criterion_id: c.id,
        score: 7,
        rationale: `ok ${c.id}`,
        evidence: [],
      })),
      findings: [],
      summary: "Looks fine.",
    });

    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ url: "https://example.com/", screenshot_path: screenshotPath }),
      _callVision: visionStub(mockJson),
    } satisfies JudgeOptions);

    expect(r.status).toBe("ok");
    expect(r.url_input).toBe("https://example.com");
    expect(r.url_final).toBe("https://example.com/");
    expect(r.title).toBe("Stub page");
    expect(r.dom).not.toBeNull();
    expect(r.console).not.toBeNull();
    expect(r.screenshot?.path).toBe(screenshotPath);
    expect(r.persona_id).toBe(DEFAULT_JUDGE_PERSONA_ID);
    expect(r.model).toBe(DEFAULT_JUDGE_MODEL);
    expect(r.rubrics).toEqual(["aesthetic"]);
    expect(r.criteria.length).toBe(AESTHETIC_CRITERIA.length);
    expect(r.verdicts.length).toBe(AESTHETIC_CRITERIA.length);
    expect(r.summary).toBe("Looks fine.");
    expect(r.cost_usd).toBeCloseTo(0.005, 5);
    expect(r.schema_version).toBe(RESULT_SCHEMA_VERSION);
  });

  it.each([true, undefined])("says whether the page was still loading (%s)", async (may_still_be_loading) => {
    const captured = fakeSee({ screenshot_path: path.join(workspace, "loading.png") });
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: (async (o: Parameters<typeof captured>[0]) => ({ ...(await captured(o)), may_still_be_loading })) as never,
      _callVision: visionStub(JSON.stringify({ verdicts: [{ criterion_id: "visual_hierarchy", score: 7, rationale: "ok", evidence: [] }], findings: [], summary: null })),
    });
    expect(r.status).toBe("ok");
    expect(r.may_still_be_loading).toBe(may_still_be_loading);
  });

  it("uses pre-existing capture without calling _see", async () => {
    const screenshotPath = path.join(workspace, "preexisting.png");
    fs.writeFileSync(screenshotPath, tinyPng());

    let seeWasCalled = false;
    const r = await judge({
      capture: {
        url_input: "https://cached.example.com",
        url_final: "https://cached.example.com/x",
        title: "Cached page",
        screenshot_path: screenshotPath,
        loaded_at: "2026-04-30T00:00:00.000Z",
      },
      artifactsRoot: workspace,
      _see: ((async () => {
        seeWasCalled = true;
        return null as unknown as SeeResult;
      }) as unknown) as typeof import("../../src/core/primitives/see.js").see,
      _callVision: visionStub(
        JSON.stringify({ verdicts: AESTHETIC_CRITERIA.map((c) => ({ criterion_id: c.id, score: 8, rationale: "", evidence: [] })), findings: [], summary: null }),
      ),
    } satisfies JudgeOptions);

    expect(seeWasCalled).toBe(false);
    expect(r.status).toBe("ok");
    expect(r.url_input).toBe("https://cached.example.com");
    expect(r.url_final).toBe("https://cached.example.com/x");
    expect(r.title).toBe("Cached page");
    expect(r.loaded_at).toBe("2026-04-30T00:00:00.000Z");
    expect(r.screenshot?.path).toBe(screenshotPath);
  });

  it("rubrics arg drives criteria + rubrics in result", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const r = await judge({
      url: "https://example.com",
      rubrics: ["dark_pattern"],
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub(JSON.stringify({ verdicts: [], findings: [], summary: null })),
    });
    expect(r.rubrics).toEqual(["dark_pattern"]);
    expect(r.criteria.length).toBe(DARK_PATTERN_CRITERIA.length);
    expect(r.criteria.every((c) => c.kind === "dark_pattern")).toBe(true);
  });

  it("custom criteria appear in result with kind=custom", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const r = await judge({
      url: "https://example.com",
      rubrics: ["aesthetic"],
      customCriteria: [
        { id: "pricing_clarity", label: "Pricing clarity", description: "Is pricing clear?" },
      ],
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub(JSON.stringify({ verdicts: [], findings: [], summary: null })),
    });
    const last = r.criteria[r.criteria.length - 1]!;
    expect(last.id).toBe("pricing_clarity");
    expect(last.kind).toBe("custom");
    expect(r.rubrics).toContain("custom");
  });

  it("propagates upstream see's cost into total cost_usd", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath, cost: 0.001 }),
      _callVision: visionStub(
        JSON.stringify({ verdicts: [], findings: [], summary: null }),
        0.005,
      ),
    });
    expect(r.cost_usd).toBeCloseTo(0.006, 5);
  });

  it("error from upstream see surfaces as status=error with the message", async () => {
    const failingSee = (async () => {
      const failed: SeeResult = {
        schema_version: RESULT_SCHEMA_VERSION,
        url_input: "https://example.com",
        url_final: "https://example.com",
        title: "",
        loaded_at: new Date().toISOString(),
        status: "error",
        error: "net::ERR_NAME_NOT_RESOLVED",
        dom: null,
        console: null,
        screenshot: null,
        note: null,
        persona_id: "see-default-desktop",
        artifacts_dir: "/tmp",
        cost_usd: 0,
        duration_ms: 1,
      };
      return failed;
    }) as unknown as typeof import("../../src/core/primitives/see.js").see;

    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: failingSee,
      _callVision: visionStub("{}"),
    });
    expect(r.status).toBe("error");
    expect(r.error).toContain("ERR_NAME_NOT_RESOLVED");
    expect(r.verdicts).toEqual([]);
  });

  it("missing url and capture throws synchronously", async () => {
    await expect(judge({ artifactsRoot: workspace } as JudgeOptions)).rejects.toThrow(
      /url.*capture/i,
    );
  });

  it("artifacts dir is unique per call", async () => {
    const ssA = path.join(workspace, "a.png");
    const ssB = path.join(workspace, "b.png");
    const stub = visionStub(JSON.stringify({ verdicts: [], findings: [], summary: null }));

    const a = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: ssA }),
      _callVision: stub,
    });
    const b = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: ssB }),
      _callVision: stub,
    });
    expect(a.artifacts_dir).not.toBe(b.artifacts_dir);
    expect(fs.existsSync(a.artifacts_dir)).toBe(true);
    expect(fs.existsSync(b.artifacts_dir)).toBe(true);
  });

  it("writes a judge.json sidecar with the full result", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub(
        JSON.stringify({ verdicts: AESTHETIC_CRITERIA.map((c) => ({ criterion_id: c.id, score: 8, rationale: "", evidence: [] })), findings: [], summary: "ok" }),
      ),
    });
    const sidecar = path.join(r.artifacts_dir, "judge.json");
    expect(fs.existsSync(sidecar)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(sidecar, "utf8"));
    expect(parsed.schema_version).toBe(RESULT_SCHEMA_VERSION);
    expect(parsed.summary).toBe("ok");
  });

  it("AUDIT_JUDGES_DIR env override changes default artifacts root", () => {
    const prev = process.env.AUDIT_JUDGES_DIR;
    try {
      process.env.AUDIT_JUDGES_DIR = "/tmp/judge-test-override";
      expect(defaultJudgeArtifactsRoot()).toBe("/tmp/judge-test-override");
    } finally {
      if (prev === undefined) delete process.env.AUDIT_JUDGES_DIR;
      else process.env.AUDIT_JUDGES_DIR = prev;
    }
  });

  it("model option propagates into the result envelope", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const r = await judge({
      url: "https://example.com",
      model: "claude-haiku-4-5-20251001",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub(JSON.stringify({ verdicts: [], findings: [], summary: null })),
    });
    expect(r.model).toBe("claude-haiku-4-5-20251001");
  });

  it("fails with the reason and the cost when the model gives no answer", async () => {
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: path.join(workspace, "ss.png") }),
      _callVision: async () => ({ ...(await visionStub("", 0.003)()), noAnswer: "The model declined this request." }),
    });
    expect(r).toMatchObject({ status: "error", verdicts: [], findings: [] });
    expect(r.error).toMatch(/gave no judgment\. The model declined/);
    expect(r.error).not.toMatch(/judge prompt/);
    expect(r.cost_usd).toBeGreaterThanOrEqual(0.003);
  });

  it("vision returns malformed JSON → status error, no verdicts, no finding about the page", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub("totally not json", 0.003),
    });
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/could not be read/i);
    expect(r.verdicts).toEqual([]);
    expect(r.findings).toEqual([]);
    expect(r.overall_score).toBeNull();
    // cost still recorded
    expect(r.cost_usd).toBeCloseTo(0.003, 5);
  });

  it("overall_score is null when the verdicts do not cover the rubric", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const mock = JSON.stringify({
      verdicts: [
        { criterion_id: "visual_hierarchy", score: 8, rationale: "x", evidence: [] },
        { criterion_id: "typography", score: 6, rationale: "y", evidence: [] },
      ],
      findings: [],
      summary: null,
    });
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub(mock),
    });
    // Only 2 of the aesthetic rubric's criteria were scored: there is no
    // overall score, and the summary names the ones left out.
    expect(r.overall_score).toBeNull();
    expect(r.summary).toBe(
      `Not scored: ${AESTHETIC_CRITERIA.filter((c) => c.id !== "visual_hierarchy" && c.id !== "typography")
        .map((c) => c.id)
        .join(", ")}.`,
    );
  });

  // ── ADR-034 — diagnostics.visual mirror ───────────────
  it("emits diagnostics.visual mirroring its own verdicts/findings/summary", async () => {
    const screenshotPath = path.join(workspace, "ss.png");
    const mock = JSON.stringify({
      verdicts: [
        { criterion_id: "visual_hierarchy", score: 9, rationale: "Strong.", evidence: [] },
      ],
      findings: [
        {
          severity: "low",
          criterion_id: "visual_hierarchy",
          description: "Minor whitespace gap.",
          location: "hero",
          recommendation: "Tighten margin.",
        },
      ],
      summary: "Strong layout overall.",
    });
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub(mock, 0.012),
    });
    expect(r.status).toBe("ok");
    expect(r.diagnostics).toBeDefined();
    expect(r.diagnostics?.collected_at).toBe("always");
    expect(r.diagnostics?.visual).toBeDefined();
    expect(r.diagnostics?.visual?.scored).toBe(true);
    expect(r.diagnostics?.visual?.rubrics).toContain("aesthetic");
    expect(r.diagnostics?.visual?.verdicts).toHaveLength(1);
    expect(r.diagnostics?.visual?.verdicts[0]?.criterion_id).toBe("visual_hierarchy");
    // The mirror attaches label + kind so consumers don't need to join the rubric.
    expect(r.diagnostics?.visual?.verdicts[0]?.label).toBe("Visual hierarchy");
    expect(r.diagnostics?.visual?.verdicts[0]?.kind).toBe("aesthetic");
    expect(r.diagnostics?.visual?.findings).toHaveLength(1);
    // One verdict over the full aesthetic rubric: no overall score, and the
    // summary names the criteria left out before the model's own words.
    expect(r.diagnostics?.visual?.summary).toBe(
      `Not scored: ${AESTHETIC_CRITERIA.slice(1)
        .map((c) => c.id)
        .join(", ")}. Strong layout overall.`,
    );
    expect(r.diagnostics?.visual?.overall_score).toBeNull();
  });

  it("emits a vision_error diagnostics.visual envelope when status='error'", async () => {
    // Force the inner see to fail so the judge result is status='error'.
    const r = await judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      _see: async () => {
        throw new Error("simulated capture failure");
      },
      _callVision: visionStub("{}"),
    });
    expect(r.status).toBe("error");
    expect(r.diagnostics?.visual?.scored).toBe(false);
    expect(r.diagnostics?.visual?.skip_reason).toBe("vision_error");
  });
});


// ─────────────────────────────────────────────────────────────
// What the model returns is checked before it is scored
// ─────────────────────────────────────────────────────────────

describe("judge — a reply that cannot be scored as asked", () => {
  const FOUR = [
    { id: "c1", label: "One", description: "First criterion." },
    { id: "c2", label: "Two", description: "Second criterion." },
    { id: "c3", label: "Three", description: "Third criterion." },
    { id: "c4", label: "Four", description: "Fourth criterion." },
  ];

  async function judgeWith(reply: string) {
    const screenshotPath = path.join(workspace, "ss.png");
    return judge({
      url: "https://example.com",
      artifactsRoot: workspace,
      rubrics: [],
      customCriteria: FOUR,
      _see: fakeSee({ screenshot_path: screenshotPath }),
      _callVision: visionStub(reply, 0.004),
    });
  }

  const v = (id: string, score: unknown) => ({ criterion_id: id, score, rationale: "r", evidence: [] });

  it("scores the page when every criterion has one valid verdict", async () => {
    const r = await judgeWith(
      JSON.stringify({ verdicts: [v("c1", 8), v("c2", 8), v("c3", 8), v("c4", 8)], findings: [], summary: "Fine." }),
    );
    expect(r.criteria.map((c) => c.id)).toEqual(["c1", "c2", "c3", "c4"]);
    expect(r.status).toBe("ok");
    expect(r.overall_score).toBe(8);
    expect(r.summary).toBe("Fine.");
  });

  it("gives no overall score when a criterion was not scored, and names it", async () => {
    const r = await judgeWith(
      JSON.stringify({ verdicts: [v("c1", 8), v("c2", 8), v("c3", 8)], findings: [], summary: "Mostly fine." }),
    );
    expect(r.status).toBe("ok");
    expect(r.verdicts.map((x) => x.criterion_id)).toEqual(["c1", "c2", "c3"]);
    expect(r.overall_score).toBeNull();
    expect(r.summary).toContain("Not scored: c4");
    expect(r.summary).toContain("Mostly fine.");
    expect(r.diagnostics?.visual?.overall_score).toBeNull();
  });

  it("does not turn a null score into 0", async () => {
    const r = await judgeWith(
      JSON.stringify({ verdicts: [v("c1", 8), v("c2", 8), v("c3", 8), v("c4", null)], findings: [], summary: null }),
    );
    expect(r.verdicts.map((x) => x.criterion_id)).toEqual(["c1", "c2", "c3"]);
    expect(r.verdicts.every((x) => x.score === 8)).toBe(true);
    expect(r.overall_score).toBeNull();
    expect(r.summary).toBe("Not scored: c4.");
  });

  it("does not let a repeated verdict hide a missing one", async () => {
    const r = await judgeWith(
      JSON.stringify({ verdicts: [v("c1", 8), v("c1", 9), v("c2", 8), v("c3", 8)], findings: [], summary: null }),
    );
    expect(r.verdicts.map((x) => x.criterion_id)).toEqual(["c1", "c2", "c3"]);
    expect(r.verdicts[0]!.score).toBe(8);
    expect(r.overall_score).toBeNull();
    expect(r.summary).toContain("c4");
  });

  it("drops a score outside 0–10 instead of clamping it", async () => {
    const r = await judgeWith(
      JSON.stringify({ verdicts: [v("c1", 8), v("c2", 8), v("c3", 8), v("c4", 75)], findings: [], summary: null }),
    );
    expect(r.verdicts.map((x) => x.criterion_id)).toEqual(["c1", "c2", "c3"]);
    expect(r.overall_score).toBeNull();
  });

  it("fails when no verdict is usable (a 0–100 scale)", async () => {
    const r = await judgeWith(
      JSON.stringify({ verdicts: [v("c1", 80), v("c2", 75), v("c3", 60), v("c4", 90)], findings: [], summary: null }),
    );
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/no usable score/i);
    expect(r.verdicts).toEqual([]);
    expect(r.overall_score).toBeNull();
    expect(r.diagnostics?.visual?.scored).toBe(false);
    expect(r.cost_usd).toBeCloseTo(0.004, 5);
  });

  it("fails when the reply is not JSON, and reports no finding about the page", async () => {
    const r = await judgeWith("Sorry, I cannot score this page.");
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/could not be read/i);
    expect(r.findings).toEqual([]);
    expect(r.overall_score).toBeNull();
    expect(r.diagnostics?.visual?.scored).toBe(false);
    expect(r.cost_usd).toBeCloseTo(0.004, 5);
  });

  it("fails when the reply is an empty object", async () => {
    const r = await judgeWith("{}");
    expect(r.status).toBe("error");
    expect(r.verdicts).toEqual([]);
    expect(r.overall_score).toBeNull();
  });
});
