/**
 * Result contract 2.0.0.
 *
 * Two kinds of change land in this version, and each has its own block
 * below:
 *
 *   - Additive fields that later changes fill in (execution-failure fields on
 *     the preset envelopes, page layout and "may still be loading" on the page
 *     primitives, cookie count, persona locale and viewport, two env-var
 *     scopes). Each must be optional, so a payload written before 2.0.0 keeps
 *     parsing, and each must still be validated when present.
 *   - The two loosened fields: `overall_health_score` may be null, and the
 *     descriptive `ToolCapability` fields may be left out (covered in
 *     result-schema.test.ts next to the rest of that schema).
 */

import { describe, it, expect } from "vitest";

import {
  ActResultSchema,
  AuditUrlResultSchema,
  DiagnoseResultSchema,
  DiagnosticsSchema,
  ExploreUrlResultSchema,
  ExtractResultSchema,
  PageLayoutSchema,
  PersonaSummarySchema,
  SeeResultSchema,
} from "../src/core/result-schema.js";

const shot = { path: "/tmp/a/viewport.png", sha256: "abc", width: 390, height: 844 };

const legacySee = {
  schema_version: "1.4.0",
  url_input: "https://example.com",
  url_final: "https://example.com/",
  title: "Example",
  loaded_at: "2026-04-29T08:00:00.000Z",
  status: "ok" as const,
  dom: null,
  console: null,
  screenshot: null,
  note: null,
  persona_id: "us-desktop",
  artifacts_dir: "/tmp/sees/abc",
  cost_usd: 0,
  duration_ms: 1234,
};

const legacyAct = {
  schema_version: "1.4.0",
  url_input: "https://example.com",
  url_final: "https://example.com/",
  title: "Example",
  started_at: "2026-04-29T08:00:00.000Z",
  finished_at: "2026-04-29T08:00:05.000Z",
  status: "ok" as const,
  engine: "playwright" as const,
  steps: [],
  dom: null,
  console: null,
  screenshot: null,
  persona_id: "act-default-desktop",
  artifacts_dir: "/tmp/acts/abc",
  cost_usd: 0,
  duration_ms: 5000,
};

const legacyExtract = {
  schema_version: "1.4.0",
  url_input: "https://example.com",
  url_final: "https://example.com/",
  title: "Example",
  loaded_at: "2026-04-29T08:00:00.000Z",
  status: "ok" as const,
  engine: "stagehand" as const,
  data: {},
  dom: null,
  console: null,
  screenshot: null,
  persona_id: "extract-default-desktop",
  artifacts_dir: "/tmp/extracts/abc",
  cost_usd: 0,
  duration_ms: 1500,
};

const legacyDiagnose = {
  schema_version: "1.4.0",
  url_input: "https://example.com",
  url_final: "https://example.com/",
  title: "Example",
  loaded_at: "2026-04-29T08:00:00.000Z",
  status: "ok" as const,
  executive_summary: "Healthy.",
  overall_health_score: 88,
  dimension_scores: [],
  findings: [],
  findings_by_dimension: {},
  screenshot: null,
  persona_id: "us-desktop",
  artifacts_dir: "/tmp/diag/abc",
  model: "claude-sonnet-4-5",
  cost_usd: 0.01,
  duration_ms: 4000,
};

const legacyAudit = {
  schema_version: "1.4.0",
  status: "pass" as const,
  overall_score: 8.5,
  cost_usd: 0.4,
  issues: 2,
  critical_issues: 0,
  report_json: "/tmp/r/audit.json",
  report_html: "/tmp/r/report.html",
};

const legacyExplore = {
  schema_version: "1.4.0",
  status: "pass_with_issues" as const,
  convergence: "goal_met" as const,
  criteria_met: ["checkout reached"],
  criteria_missed: [],
  total_actions: 7,
  cost_usd: 0.2,
};

const legacyPersona = {
  id: "us-desktop",
  display_name: "US desktop",
  country: "US",
  language: "en",
  device: "desktop" as const,
  payment_tier: "free" as const,
};

describe("result contract 2.0.0 — payloads written before 2.0.0 still parse", () => {
  it.each([
    ["SeeResult", SeeResultSchema, legacySee],
    ["ActResult", ActResultSchema, legacyAct],
    ["ExtractResult", ExtractResultSchema, legacyExtract],
    ["DiagnoseResult", DiagnoseResultSchema, legacyDiagnose],
    ["AuditUrlResult", AuditUrlResultSchema, legacyAudit],
    ["ExploreUrlResult", ExploreUrlResultSchema, legacyExplore],
    ["PersonaSummary", PersonaSummarySchema, legacyPersona],
  ] as const)("%s", (_name, schema, payload) => {
    expect(schema.safeParse(payload).success).toBe(true);
  });

  it("diagnostics without cookie_count", () => {
    expect(DiagnosticsSchema.safeParse({ collected_at: "always", cookies: [] }).success).toBe(true);
  });
});

describe("result contract 2.0.0 — execution failure on the preset envelopes", () => {
  it("an audit that did not complete carries the flag, the reason and a screenshot", () => {
    const failed = {
      ...legacyAudit,
      status: "fail" as const,
      execution_failed: true,
      error: "ANTHROPIC_API_KEY is not set: the audit cannot judge pages without a vision model.",
      screenshot_path: "/tmp/r/failure.png",
      warnings: ["Video recording skipped: ffmpeg is not installed."],
    };
    // Round-trip, not just success: an object schema drops keys it does not
    // know, so `success` alone would pass even if the fields did not exist.
    expect(AuditUrlResultSchema.parse(failed)).toEqual(failed);
  });

  it("keeps the verdict and the run outcome apart: a completed run may fail the page", () => {
    const parsed = AuditUrlResultSchema.parse({ ...legacyAudit, status: "fail", execution_failed: false });
    expect(parsed.status).toBe("fail");
    expect(parsed.execution_failed).toBe(false);
  });

  it("validates the new audit fields when present", () => {
    expect(AuditUrlResultSchema.safeParse({ ...legacyAudit, execution_failed: "yes" }).success).toBe(false);
    expect(AuditUrlResultSchema.safeParse({ ...legacyAudit, warnings: "one" }).success).toBe(false);
    expect(AuditUrlResultSchema.safeParse({ ...legacyAudit, warnings: [1] }).success).toBe(false);
    expect(AuditUrlResultSchema.safeParse({ ...legacyAudit, error: 42 }).success).toBe(false);
  });

  it("an explore run reports where its report was written", () => {
    const withReport = {
      ...legacyExplore,
      execution_failed: true,
      error: "Navigation timed out after 30000 ms.",
      report_json: "./reports/mcp-explore/run/audit.json",
      report_html: "./reports/mcp-explore/run/report.html",
    };
    expect(ExploreUrlResultSchema.parse(withReport)).toEqual(withReport);
    expect(ExploreUrlResultSchema.safeParse({ ...legacyExplore, report_json: 1 }).success).toBe(false);
  });
});

describe("result contract 2.0.0 — page layout and loading state", () => {
  const overflowing = {
    viewport_width: 390,
    scroll_width: 640,
    horizontal_overflow: true,
    viewport_screenshot: shot,
  };

  it.each([
    ["SeeResult", SeeResultSchema, legacySee],
    ["ActResult", ActResultSchema, legacyAct],
    ["ExtractResult", ExtractResultSchema, legacyExtract],
  ] as const)("%s accepts layout and may_still_be_loading", (_name, schema, payload) => {
    const parsed = schema.parse({ ...payload, layout: overflowing, may_still_be_loading: true });
    expect(parsed.layout).toEqual(overflowing);
    expect(parsed.may_still_be_loading).toBe(true);
  });

  it("DiagnoseResult accepts may_still_be_loading", () => {
    expect(DiagnoseResultSchema.parse({ ...legacyDiagnose, may_still_be_loading: true }).may_still_be_loading).toBe(
      true,
    );
  });

  it("a page that fits needs no viewport screenshot", () => {
    expect(
      PageLayoutSchema.safeParse({ viewport_width: 1280, scroll_width: 1280, horizontal_overflow: false })
        .success,
    ).toBe(true);
  });

  it.each([
    ["no overflow flag", { viewport_width: 390, scroll_width: 640 }],
    ["zero viewport", { viewport_width: 0, scroll_width: 0, horizontal_overflow: false }],
    ["fractional width", { viewport_width: 390.5, scroll_width: 640, horizontal_overflow: true }],
    ["negative scroll width", { viewport_width: 390, scroll_width: -1, horizontal_overflow: false }],
    [
      "screenshot without a path",
      { viewport_width: 390, scroll_width: 640, horizontal_overflow: true, viewport_screenshot: { sha256: "x" } },
    ],
  ])("rejects a layout with %s", (_why, layout) => {
    expect(PageLayoutSchema.safeParse(layout).success).toBe(false);
    expect(SeeResultSchema.safeParse({ ...legacySee, layout }).success).toBe(false);
  });

  it("rejects a non-boolean may_still_be_loading", () => {
    expect(SeeResultSchema.safeParse({ ...legacySee, may_still_be_loading: "maybe" }).success).toBe(false);
  });
});

describe("result contract 2.0.0 — health score may be unknown", () => {
  it("accepts null: no score could be computed", () => {
    expect(DiagnoseResultSchema.safeParse({ ...legacyDiagnose, overall_health_score: null }).success).toBe(
      true,
    );
  });

  it("still requires the key: absent is not the same as unknown", () => {
    const { overall_health_score: _s, ...without } = legacyDiagnose;
    expect(DiagnoseResultSchema.safeParse(without).success).toBe(false);
  });

  it("still bounds a real score to 0..100", () => {
    expect(DiagnoseResultSchema.safeParse({ ...legacyDiagnose, overall_health_score: 101 }).success).toBe(
      false,
    );
    expect(DiagnoseResultSchema.safeParse({ ...legacyDiagnose, overall_health_score: -1 }).success).toBe(
      false,
    );
  });
});

describe("result contract 2.0.0 — cookies and personas", () => {
  it("accepts a cookie count and rejects a negative or fractional one", () => {
    expect(DiagnosticsSchema.parse({ cookies: [], cookie_count: 8 }).cookie_count).toBe(8);
    expect(DiagnosticsSchema.safeParse({ cookie_count: -1 }).success).toBe(false);
    expect(DiagnosticsSchema.safeParse({ cookie_count: 1.5 }).success).toBe(false);
  });

  it("a persona summary carries its locale and viewport", () => {
    const full = { ...legacyPersona, locale: "en-US", viewport: { width: 1440, height: 900 } };
    expect(PersonaSummarySchema.parse(full)).toEqual(full);
  });

  it("rejects a viewport that is not a positive integer size", () => {
    for (const viewport of [{ width: 0, height: 900 }, { width: 1440 }, { width: 1440.5, height: 900 }]) {
      expect(PersonaSummarySchema.safeParse({ ...legacyPersona, viewport }).success).toBe(false);
    }
  });
});
