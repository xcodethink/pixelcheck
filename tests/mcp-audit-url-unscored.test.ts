/**
 * `audit_url` leaves `overall_score` out when the page was not scored.
 *
 * A unit with no score has `overall_score: 0`. The reply used to pass that
 * 0 through, so a caller read "the page scored 0" when no score came back
 * at all. The field is optional in the result schema; it is now left out,
 * and a warning says why.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import * as os from "node:os";

vi.mock("../src/core/persona.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/persona.js")>()),
  resolvePersonasDir: () => os.tmpdir(),
  loadPersonas: vi.fn(async () => new Map([["p", { id: "p", display_name: "P" }]])),
}));

const runAudit = vi.hoisted(() => vi.fn());
vi.mock("../src/core/runner.js", () => ({ runAudit }));
vi.mock("../src/core/reporter.js", () => ({ writeJsonReport: () => "/reports/run/audit.json" }));
vi.mock("../src/core/reporter-spa.js", () => ({ writeSpaReport: () => "/reports/run/audit-explorer.html" }));
// Saving a run to history writes ./reports/history.db in the working directory.
vi.mock("../src/mcp/history-save.js", () => ({ saveMcpAuditToHistory: vi.fn(async () => undefined) }));

import { auditUrlTool } from "../src/mcp/tools/audit-url.js";

function finished(unit: { scores: unknown[]; overall_score: number }, warnings: string[] = []) {
  return {
    audit: {
      run_id: "run",
      results: [{ status: "pass", issues: [], persona_id: "p", ...unit }],
      summary: { total_cost_usd: 0, critical_issues: 0 },
    },
    executionFailures: [],
    warnings,
  };
}

async function reply(): Promise<Record<string, unknown>> {
  const res = await auditUrlTool.handler({ url: "https://example.com", persona: "p", judge_by: "model" });
  return JSON.parse(res.content[0]!.text as string) as Record<string, unknown>;
}

describe("audit_url overall_score", () => {
  beforeEach(() => {
    runAudit.mockReset();
  });

  it("is the unit's score when the page was scored, with no added warning", async () => {
    runAudit.mockResolvedValue(
      finished({ scores: [{ dimension: "visual_polish", score: 7.5, justification: "j" }], overall_score: 7.5 }),
    );
    const r = await reply();
    expect(r.overall_score).toBe(7.5);
    expect(r).not.toHaveProperty("warnings");
  });

  it("is left out when the page was not scored, and a warning says so", async () => {
    runAudit.mockResolvedValue(finished({ scores: [], overall_score: 0 }, ["ffmpeg missing"]));
    const r = await reply();
    expect(r).not.toHaveProperty("overall_score");
    expect(r.warnings).toEqual([
      "ffmpeg missing",
      "Not scored: no score came back for this page, so overall_score is omitted.",
    ]);
  });
});
