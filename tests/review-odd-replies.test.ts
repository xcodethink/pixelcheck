/**
 * What `compare`, `judge` and `diagnose` make of a model reply that is JSON
 * but not quite what was asked for: values of the wrong kind, a criterion
 * answered twice, evidence that points at nothing. Whatever cannot be used is
 * left out or refused; it never turns into a score or a fact.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AESTHETIC_CRITERIA } from "../src/core/critics/aesthetic.js";
import { parseCompareRawJson } from "../src/core/primitives/compare.js";
import {
  buildDimensionScores,
  computeOverallHealthScore,
  diagnose,
  parseDiagnoseRawJson,
  serializeDiagnosticsForPrompt,
} from "../src/core/primitives/diagnose.js";
import { parseJudgeRawJson } from "../src/core/primitives/judge.js";
import type { SeeResult } from "../src/core/primitives/see.js";
import { RESULT_SCHEMA_VERSION } from "../src/core/result-schema.js";

const [FIRST, SECOND, THIRD] = AESTHETIC_CRITERIA;
const criteria = [FIRST, SECOND, THIRD];

type Diagnostics = NonNullable<SeeResult["diagnostics"]>;

/** Diagnostics with the parts named, each as small as it can be. */
function measured(...parts: Array<"performance" | "network" | "cookies" | "storage" | "popups">): Diagnostics {
  const all = {
    performance: {
      lcp_ms: 4200, cls: 0.05, inp_ms: null, fcp_ms: 900, ttfb_ms: 200, dom_content_loaded_ms: 800, load_ms: 2000,
      resources: { total: 3, script: 1, stylesheet: 1, image: 1, xhr_or_fetch: 0 }, transfer_bytes: 1000, window_ms: 3000,
    },
    network: { request_count: 3, failure_count: 0, requests: [], failures: [] },
    cookies: [{ name: "id", value: "[REDACTED]", domain: "shop.example", path: "/", expires: -1, http_only: false, secure: true }],
    storage: { local_storage: {}, session_storage: {}, local_storage_keys: 2, session_storage_keys: 0 },
    popups: [{ index: 0, url: "https://ads.example/", title: "Offer", body_text: "", closed: false }],
  };
  return { collected_at: "always", ...Object.fromEntries(parts.map((p) => [p, all[p]])) } as Diagnostics;
}

function finding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "slow",
    severity: "critical",
    dimension: "performance",
    title: "The page is slow",
    description: "The largest element took 4.2 s.",
    recommendation: "Preload it.",
    confidence: 1,
    evidence_refs: [{ path: "/diagnostics/performance/lcp_ms", value: "4200" }],
    ...over,
  };
}

describe("a comparison", () => {
  const entry = (id: string, winner: string, a: unknown = null, b: unknown = null) => ({
    criterion_id: id, winner, score_a: a, score_b: b, rationale: "seen",
  });

  it("takes a score that is not a number as no score, never as 0", () => {
    for (const none of ["", "  ", false, [], {}, "n/a"]) {
      const { perCriterion } = parseCompareRawJson({ per_criterion: [entry(FIRST.id, "a", none, 8)] }, criteria);
      expect(perCriterion, JSON.stringify(none)).toMatchObject([{ score_a: null, score_b: 8, winner: "a" }]);
    }
  });

  it("reads a score written as text", () => {
    const { perCriterion } = parseCompareRawJson({ per_criterion: [entry(FIRST.id, "tie", "3", "8.5")] }, criteria);
    expect(perCriterion).toMatchObject([{ score_a: 3, score_b: 8.5, winner: "b" }]);
  });

  it("counts a criterion once, however often the model answered it", () => {
    const reply = {
      per_criterion: [entry(FIRST.id, "a"), entry(FIRST.id, "a"), entry(SECOND.id, "b"), entry(THIRD.id, "b")],
    };
    const { perCriterion, overallWinner } = parseCompareRawJson(reply, criteria);
    expect(perCriterion.map((v) => v.criterion_id)).toEqual([FIRST.id, SECOND.id, THIRD.id]);
    expect(overallWinner).toBe("b");
  });

  it("leaves out entries it cannot place", () => {
    const reply = {
      per_criterion: [null, "a", { winner: "a" }, { criterion_id: FIRST.id }, { criterion_id: 7, winner: "a" }, { criterion_id: SECOND.id, winner: "b", rationale: 5 }],
    };
    expect(parseCompareRawJson(reply, criteria).perCriterion).toEqual([
      { criterion_id: SECOND.id, score_a: null, score_b: null, winner: "b", rationale: "" },
    ]);
  });
});

describe("a review of one page", () => {
  const reply = (over: object) => parseJudgeRawJson({ verdicts: [], findings: [], ...over }, criteria, {
    text: "", inputTokens: 0, outputTokens: 0, costUsd: 0.01,
  });

  it("keeps only verdicts and findings it can place, with empty text for what is missing", () => {
    const got = reply({
      verdicts: [null, 7, { score: 5 }, { criterion_id: FIRST.id, score: "7", evidence: ["a", 1] }, { criterion_id: SECOND.id, score: " " }],
      findings: [null, "x", { description: "no severity" }, { severity: "high", criterion_id: 4 }],
    });
    expect(got.verdicts).toEqual([{ criterion_id: FIRST.id, score: 7, rationale: "", evidence: ["a"] }]);
    expect(got.findings).toEqual([
      { severity: "high", criterion_id: null, description: "", location: undefined, recommendation: "" },
    ]);
  });
});

describe("a diagnosis", () => {
  it("takes a confidence that is not a number as unsure, so that a critical finding still costs points", () => {
    const seen = measured("performance");
    for (const none of [null, "", undefined, "high", true, []]) {
      const { findings } = parseDiagnoseRawJson({ findings: [finding({ confidence: none })] }, seen);
      expect(findings[0]?.confidence, JSON.stringify(none)).toBe(0.5);
      expect(computeOverallHealthScore(buildDimensionScores(findings, seen), findings)).toBeLessThan(90);
    }
  });

  it("reads a confidence written as text", () => {
    const { findings } = parseDiagnoseRawJson({ findings: [finding({ confidence: "0.9" })] }, measured("performance"));
    expect(findings[0].confidence).toBe(0.9);
  });

  it("does not take the root of everything as evidence for a finding", () => {
    for (const nothing of ["/", "/diagnostics", "/diagnostics/", "//"]) {
      const { findings, dropped } = parseDiagnoseRawJson(
        { findings: [finding({ evidence_refs: [{ path: nothing, value: "" }] })] },
        measured("performance"),
      );
      expect(findings, nothing).toEqual([]);
      expect(dropped).toEqual([
        { title: "The page is slow", reason: "it is critical but its evidence_refs name no path that was measured or scored." },
      ]);
    }
  });

  it("takes a whole section, or a detail below what it was shown, as evidence", () => {
    for (const real of ["/diagnostics/performance", "/diagnostics/performance/", "/diagnostics/performance/lcp_ms/of_the_image"]) {
      const { findings } = parseDiagnoseRawJson(
        { findings: [finding({ evidence_refs: [{ path: real, value: "x" }] })] },
        measured("performance"),
      );
      expect(findings.map((f) => f.evidence_refs[0].path), real).toEqual([real]);
    }
  });

  it("leaves out evidence and standards it cannot read, and keeps the finding", () => {
    const { findings } = parseDiagnoseRawJson(
      {
        findings: [
          finding({
            evidence_refs: [null, "x", {}, { path: "/diagnostics/performance/lcp_ms", value: 4200, note: "slow" }, { path: "/diagnostics/performance/cls", value: null }],
            standards_mapping: [null, 3, { framework: "WCAG 2.2" }, { id: "LCP" }, { framework: "Core Web Vitals", id: "LCP" }],
          }),
        ],
      },
      measured("performance"),
    );
    expect(findings[0].evidence_refs).toEqual([
      { path: "/diagnostics/performance/lcp_ms", value: "4200", note: "slow" },
      { path: "/diagnostics/performance/cls", value: "", note: undefined },
    ]);
    expect(findings[0].standards_mapping).toEqual([
      { framework: "Core Web Vitals", id: "LCP", url: undefined, label: undefined },
    ]);
  });

  it("drops a finding about something that was not measured, and says so", () => {
    const low = (dimension: string) => finding({ severity: "low", dimension, evidence_refs: [] });
    const kept = (dimension: string, seen: Diagnostics | undefined) => {
      const { findings, dropped } = parseDiagnoseRawJson({ findings: [low(dimension)] }, seen);
      if (findings.length === 0) expect(dropped[0].reason).toBe(`nothing was measured for the dimension ${dimension}.`);
      return findings.length === 1;
    };
    expect(kept("whitebox", measured())).toBe(false);
    for (const part of ["network", "popups", "cookies", "storage"] as const) {
      expect(kept("whitebox", measured(part)), part).toBe(true);
    }
    expect(kept("privacy", measured("network"))).toBe(false);
    expect(kept("privacy", measured("cookies"))).toBe(true);
    expect(kept("privacy", measured("storage"))).toBe(true);
    expect(kept("visual", measured("network"))).toBe(false);
    for (const free of ["accessibility", "security", "seo", "cross_cutting"]) expect(kept(free, measured()), free).toBe(true);
  });

  it("with nothing measured at all, keeps only findings that claim no measurement", () => {
    const kept = ["security", "seo", "cross_cutting", "performance", "visual", "whitebox", "privacy", "accessibility"].filter(
      (dimension) =>
        parseDiagnoseRawJson({ findings: [finding({ severity: "low", dimension })] }, undefined).findings.length === 1,
    );
    expect(kept).toEqual(["security", "seo", "cross_cutting"]);
  });

  it("names a finding without an id and with a title that has no letters", () => {
    const { findings } = parseDiagnoseRawJson({ findings: [finding({ id: "", title: "???" })] }, measured("performance"));
    expect(findings[0].id).toBe("performance_issue");
  });

  it("shows the model each popup, whether it is open, and a finding about it counts as evidence", () => {
    const seen = measured("popups");
    seen.popups!.push({ index: 1, url: "", title: "", body_text: "", closed: true });
    const text = serializeDiagnosticsForPrompt(seen);
    expect(text).toContain('/diagnostics/popups/0 = open | url=https://ads.example/ | title="Offer"');
    expect(text).toContain("/diagnostics/popups/1 = closed | url=(none)");
    const about = finding({ dimension: "whitebox", evidence_refs: [{ path: "/diagnostics/popups/1", value: "closed" }] });
    expect(parseDiagnoseRawJson({ findings: [about] }, seen).findings).toHaveLength(1);
  });
});

describe("a whole diagnosis", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "odd-replies-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  );

  function run(reply: object, over: Partial<SeeResult> = {}) {
    const screenshot = path.join(dir, "page.png");
    fs.writeFileSync(screenshot, PNG);
    return diagnose({
      url: "https://shop.example/",
      artifactsRoot: dir,
      _see: async () => ({
        schema_version: RESULT_SCHEMA_VERSION, url_input: "https://shop.example/", url_final: "https://shop.example/", title: "Shop",
        loaded_at: new Date().toISOString(), status: "ok", dom: { interactive_count: 0, headings: [], summary: "" },
        console: { errors_count: 0, errors: [] }, screenshot: { path: screenshot, sha256: "0", bytes: PNG.length, width: 1, height: 1 },
        note: null, persona_id: "p", artifacts_dir: dir, cost_usd: 0.02, duration_ms: 1, diagnostics: measured("performance"), ...over,
      }) as SeeResult,
      _callVision: async () => ({ text: JSON.stringify(reply), inputTokens: 1, outputTokens: 1, costUsd: 0.03 }),
    });
  }

  it("lists the findings by severity, then by how sure the model is", async () => {
    const r = await run({
      executive_summary: "Slow.",
      findings: [
        finding({ id: "low", severity: "low", confidence: 1 }),
        finding({ id: "unsure", severity: "high", confidence: 0.2 }),
        finding({ id: "sure", severity: "high", confidence: 0.9 }),
        finding({ id: "worst", severity: "critical", confidence: 0.1 }),
      ],
    });
    expect(r.findings.map((f) => f.id)).toEqual(["worst", "sure", "unsure", "low"]);
  });

  it("has a summary also when the model wrote none", async () => {
    expect((await run({ findings: [] })).executive_summary).toBe("No findings.");
    expect((await run({ findings: [finding()] })).executive_summary).toBe(
      "Diagnose produced findings but no executive summary.",
    );
  });

  it("without a screenshot fails, and still says what the capture cost", async () => {
    const r = await run({ findings: [] }, { screenshot: null });
    expect(r).toMatchObject({ status: "error", overall_health_score: null, cost_usd: 0.02 });
    expect(r.error).toMatch(/no screenshot/);
  });

  it("passes on that the page kept the visitor out", async () => {
    const page_problem = { kind: "captcha", evidence: "a challenge" } as unknown as SeeResult["page_problem"];
    const r = await run({ executive_summary: "x", findings: [] }, { page_problem, may_still_be_loading: true });
    expect(r).toMatchObject({ page_problem, may_still_be_loading: true });
  });
});
