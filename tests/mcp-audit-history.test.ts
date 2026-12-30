/**
 * An audit run over MCP is saved to the history database that
 * `get_last_report` reads.
 *
 * `audit_url` and `explore_url` declared that they write history, but only
 * the CLI saved runs to `./reports/history.db`. After an MCP audit,
 * `get_last_report` answered "no audits found in history", or returned an
 * older CLI run from the same project as if it were the one just made.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const state = vi.hoisted(() => ({ dir: "" }));

vi.mock("../src/core/persona.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/persona.js")>()),
  loadProjectPersonas: vi.fn(() => new Map([["p1", { id: "p1", country: "US", device_class: "desktop" }]])),
}));

// The audit pipeline, replaced: the presets only need a finished run back.
const runAudit = vi.hoisted(() => vi.fn());
vi.mock("../src/core/runner.js", () => ({ runAudit }));
vi.mock("../src/core/reporter.js", () => ({ writeJsonReport: () => "/reports/run/audit.json" }));
vi.mock("../src/core/reporter-spa.js", () => ({ writeSpaReport: () => "/reports/run/audit-explorer.html" }));
vi.mock("../src/core/url-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/url-guard.js")>()),
  assertSafeUrlResolved: vi.fn(async () => undefined),
}));

import { auditUrlTool } from "../src/mcp/tools/audit-url.js";
import { exploreUrlTool } from "../src/mcp/tools/explore-url.js";
import { getLastReportTool } from "../src/mcp/tools/get-last-report.js";

function finishedRun(runId: string, startedAt: string) {
  return {
    audit: {
      schema_version: "2.1.0",
      run_id: runId,
      project_name: "mcp",
      base_url: "https://shop.example/",
      started_at: startedAt,
      finished_at: startedAt,
      duration_ms: 1000,
      results: [
        {
          persona_id: "p1",
          scenario_id: "s1",
          status: "pass",
          overall_score: 8,
          scores: [{ dimension: "aesthetic", score: 8, justification: "" }],
          issues: [],
        },
      ],
      summary: {
        total: 1,
        pass: 1,
        pass_with_issues: 0,
        fail: 0,
        total_issues: 0,
        critical_issues: 0,
        total_cost_usd: 0.1,
      },
    },
    executionFailures: [],
    warnings: [],
  };
}

let cwd: string;

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-history-"));
  state.dir = cwd;
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  runAudit.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(cwd, { recursive: true, force: true });
});

async function lastReportId(): Promise<string> {
  const r = await getLastReportTool.handler({});
  const text = r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  if (text === "no audits found in history") return text;
  return (JSON.parse(text) as { id: string }).id;
}

describe("MCP audits in history", () => {
  it("get_last_report returns the run audit_url just made", async () => {
    runAudit.mockResolvedValue(finishedRun("2026-12-21_1000_mcp", "2026-12-21T10:00:00.000Z"));
    const r = await auditUrlTool.handler({ url: "https://shop.example/", judge_by: "model" });
    expect(r.isError).not.toBe(true);
    expect(fs.existsSync(path.join(cwd, "reports", "history.db"))).toBe(true);
    expect(await lastReportId()).toBe("2026-12-21_1000_mcp");
  });

  it("get_last_report returns the run explore_url just made", async () => {
    runAudit.mockResolvedValue(finishedRun("2026-12-21_1100_mcp-explore", "2026-12-21T11:00:00.000Z"));
    const r = await exploreUrlTool.handler({ url: "https://shop.example/", goal: "find pricing", judge_by: "model" });
    expect(r.isError).not.toBe(true);
    expect(await lastReportId()).toBe("2026-12-21_1100_mcp-explore");
  });

  it("a run explore_url makes needs every success criterion to pass", async () => {
    runAudit.mockResolvedValue(finishedRun("2026-12-21_1100_mcp-explore", "2026-12-21T11:00:00.000Z"));
    await exploreUrlTool.handler({ url: "https://shop.example/", goal: "find pricing", judge_by: "model" });
    expect(runAudit).toHaveBeenCalledWith(expect.objectContaining({ needsEveryCriterion: true }));
  });

  it("returns the newer of two runs", async () => {
    runAudit.mockResolvedValueOnce(finishedRun("2026-12-21_0900_mcp", "2026-12-21T09:00:00.000Z"));
    await auditUrlTool.handler({ url: "https://shop.example/", judge_by: "model" });
    runAudit.mockResolvedValueOnce(finishedRun("2026-12-21_0930_mcp", "2026-12-21T09:30:00.000Z"));
    await auditUrlTool.handler({ url: "https://shop.example/", judge_by: "model" });
    expect(await lastReportId()).toBe("2026-12-21_0930_mcp");
  });

  it("git-ignores the reports folder that holds the database", async () => {
    runAudit.mockResolvedValue(finishedRun("2026-12-21_1200_mcp", "2026-12-21T12:00:00.000Z"));
    await auditUrlTool.handler({ url: "https://shop.example/", judge_by: "model" });
    const ignore = path.join(cwd, "reports", ".gitignore");
    expect(fs.existsSync(ignore)).toBe(true);
    expect(fs.readFileSync(ignore, "utf8").split("\n")).toContain("*");
  });

  it("keeps a .gitignore the project already has in the reports folder", async () => {
    fs.mkdirSync(path.join(cwd, "reports"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "reports", ".gitignore"), "history.db\n");
    runAudit.mockResolvedValue(finishedRun("2026-12-21_1300_mcp", "2026-12-21T13:00:00.000Z"));
    await auditUrlTool.handler({ url: "https://shop.example/", judge_by: "model" });
    expect(fs.readFileSync(path.join(cwd, "reports", ".gitignore"), "utf8")).toBe("history.db\n");
    expect(await lastReportId()).toBe("2026-12-21_1300_mcp");
  });
});
