/**
 * A disk that fills up while PixelCheck works.
 *
 * What was measured before the disk was full has been paid for, so a write
 * that fails must cost the file and nothing else: the reply still has the
 * result and the money spent, and says which file is missing. The full disk
 * is a fake ENOSPC from the file system functions PixelCheck calls.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Persona, Scenario, StepResult } from "../src/core/types.js";

/** Whether a write to this path finds the disk full. */
const disk = vi.hoisted(() => ({ fullFor: (_file: string): boolean => false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const full = (call: string, file: unknown): void => {
    if (typeof file === "string" && disk.fullFor(file)) {
      throw Object.assign(new Error(`ENOSPC: no space left on device, ${call}`), { code: "ENOSPC" });
    }
  };
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      // A disk fills up in the middle of a file: a part of it is there.
      if (typeof args[0] === "string" && disk.fullFor(args[0])) actual.writeFileSync(args[0], "{");
      full("write", args[0]);
      actual.writeFileSync(...args);
    },
    mkdirSync: (...args: Parameters<typeof actual.mkdirSync>) => {
      full(`mkdir '${String(args[0])}'`, args[0]);
      return actual.mkdirSync(...args);
    },
  };
});

const runStep = vi.hoisted(() => vi.fn<(step: { id: string }) => Promise<StepResult>>());
vi.mock("../src/handlers/index.js", () => ({
  executeStep: async (step: { id: string }, ctx: { cost: { value: number } }) => {
    ctx.cost.value += 0.25;
    return runStep(step);
  },
}));
vi.mock("../src/core/stagehand-wrapper.js", () => ({
  createStagehandWrapper: async () => ({
    page: { on: vi.fn(), off: vi.fn(), url: () => "https://example.com" },
    stagehand: {},
    fingerprint: { id: "fp" },
    close: async () => undefined,
    harPath: "/nowhere/network.har",
  }),
}));

const runCritic = vi.hoisted(() => vi.fn());
vi.mock("../src/core/critic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/core/critic.js")>()),
  runCritic,
}));

import { runBenchmark } from "../src/benchmark/runner.js";
import { runCalibration } from "../src/calibration/runner.js";
import { describeError } from "../src/core/error-text.js";
import { judge } from "../src/core/primitives/judge.js";
import {
  AuditUrlResultSchema,
  BenchmarkReportSchema,
  CalibrateCriticResultSchema,
  CalibrationReportSchema,
  ExploreUrlResultSchema,
} from "../src/core/result-schema.js";
import * as runner from "../src/core/runner.js";
import { PersonaSchema, ProjectConfigSchema, ScenarioSchema } from "../src/core/types.js";
import { auditUrlTool } from "../src/mcp/tools/audit-url.js";
import { calibrateCriticTool } from "../src/mcp/tools/calibrate-critic.js";
import { exploreUrlTool } from "../src/mcp/tools/explore-url.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-disk-full-"));
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  runStep.mockImplementation(async (step) => ({ step_id: step.id, status: "pass", duration_ms: 1 }) as StepResult);
});

afterEach(() => {
  disk.fullFor = () => false;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const persona: Persona = PersonaSchema.parse({
  id: "p",
  display_name: "P",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "UTC",
  device_class: "desktop",
  payment_tier: "free",
  mental_model: "casual",
});
const scenario = (id: string): Scenario =>
  ScenarioSchema.parse({
    id,
    name: id,
    priority: "P1",
    goal: "g",
    applies_to: { personas: ["p"] },
    mode: "scripted",
    steps: [{ id: "s", type: "visit", url: "https://example.com" }],
  });
const config = ProjectConfigSchema.parse({ project_name: "t", base_url: "https://example.com", default_concurrency: 1, budget_usd: 10 });

describe("audit_url and explore_url with a model, when the report cannot be written", () => {
  /** An audit that ended, with $0.42 spent. */
  function finishedAudit(outputRoot: string): Awaited<ReturnType<typeof runner.runAudit>> {
    const runDir = path.join(outputRoot, "run");
    fs.mkdirSync(runDir, { recursive: true });
    const now = "2026-12-27T00:00:00.000Z";
    return {
      audit: {
        run_id: "run",
        project_name: "mcp",
        base_url: "https://example.com",
        started_at: now,
        finished_at: now,
        duration_ms: 1,
        results: [
          {
            scenario_id: "mcp-audit",
            scenario_name: "Audit",
            persona_id: "p",
            persona_display_name: "P",
            started_at: now,
            finished_at: now,
            duration_ms: 1,
            status: "pass_with_issues",
            fingerprint_id: "fp",
            steps: [],
            scores: [{ dimension: "clarity", score: 6, justification: "j" }],
            overall_score: 6,
            issues: [{ severity: "medium", description: "d", recommendation: "r" }],
            artifacts: {},
            cost_usd: 0.42,
            agent_summary: { convergence_reason: "goal_met", criteria_met: ["c0"], criteria_missed: [], total_actions: 3 },
          },
        ],
        summary: { total: 1, pass: 0, pass_with_issues: 1, fail: 0, total_cost_usd: 0.42, total_issues: 1, critical_issues: 0 },
        config,
      } as never,
      eventBus: undefined,
      executionFailures: [],
      warnings: [],
    } as never;
  }

  const tools = [
    ["audit_url", auditUrlTool, {}, AuditUrlResultSchema],
    ["explore_url", exploreUrlTool, { goal: "find the price" }, ExploreUrlResultSchema],
  ] as const;

  async function call(tool: (typeof tools)[number][1], args: object): Promise<Record<string, unknown>> {
    vi.spyOn(runner, "runAudit").mockImplementation(async (opts) => finishedAudit(opts.outputRoot));
    const res = await tool.handler({ url: "https://example.com", judge_by: "model", ...args });
    expect(res.isError).toBeFalsy();
    return JSON.parse(res.content[0]!.text as string) as Record<string, unknown>;
  }

  it.each(tools)("%s keeps the result and the cost, and names both files", async (_name, tool, args, schema) => {
    disk.fullFor = (file) => /audit\.json$|audit-explorer\.html$/.test(file);

    const reply = await call(tool, args);

    expect(reply).toMatchObject({ status: "pass_with_issues", cost_usd: 0.42 });
    expect(reply).not.toHaveProperty("report_json");
    expect(reply).not.toHaveProperty("report_html");
    const warnings = (reply.warnings as string[]).join("\n");
    expect(warnings).toMatch(/audit\.json could not be written: ENOSPC/);
    expect(warnings).toMatch(/audit-explorer\.html could not be written: ENOSPC/);
    expect(schema.safeParse(reply).success).toBe(true);
  });

  it.each(tools)("%s still gives the report that could be written, and leaves no half of the other", async (_name, tool, args) => {
    disk.fullFor = (file) => file.endsWith("audit.json");

    const reply = await call(tool, args);

    expect(reply).not.toHaveProperty("report_json");
    expect(fs.existsSync(reply.report_html as string)).toBe(true);
    expect(fs.existsSync(path.join(path.dirname(reply.report_html as string), "audit.json"))).toBe(false);
  });
});

describe("a run of several units", () => {
  it("ends the unit whose folder cannot be made as failed, and keeps the others and their cost", async () => {
    disk.fullFor = (file) => file.endsWith("p__second");

    const { audit, executionFailures } = await runner.runAudit({
      config,
      personas: new Map([["p", persona]]),
      scenarios: ["first", "second", "third"].map(scenario),
      matrix: ["first", "second", "third"].map((id) => ({ scenario: scenario(id), personaId: "p" })),
      outputRoot: path.join(dir, "reports"),
      headless: true,
    });

    expect(audit.results.map((r) => [r.scenario_id, r.status, r.cost_usd])).toEqual([
      ["first", "pass", 0.25],
      ["second", "fail", 0],
      ["third", "pass", 0.25],
    ]);
    expect(audit.summary.total_cost_usd).toBeCloseTo(0.5, 9);
    expect(executionFailures).toHaveLength(1);
    expect(executionFailures[0]).toMatchObject({ scenario_id: "second", error: expect.stringMatching(/ENOSPC: no space left/) as string });
  });
});

describe("calibration and benchmark reports", () => {
  function samplesFolder(): string {
    const folder = path.join(dir, "samples");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "page.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
    const labels = [{ dimension: "clarity", min_score: 5, max_score: 9 }];
    fs.writeFileSync(
      path.join(folder, "one.json"),
      JSON.stringify({ id: "one", description: "d", screenshot: "page.png", instruction: "i", scenario_goal: "g", persona_id: "p", labels }),
    );
    runCritic.mockResolvedValue({ scores: [{ dimension: "clarity", score: 7, justification: "j" }], issues: [], costUsd: 0.03 });
    return folder;
  }

  it("a calibration returns its result and what it cost, and says that no report was written", async () => {
    const fixturesDir = samplesFolder();
    disk.fullFor = (file) => /calibration\.(json|md)$/.test(file);

    const report = await runCalibration({ fixturesDir, model: "m", tag: "t", outputDir: path.join(dir, "out") });

    expect(report.total_cost_usd).toBeCloseTo(0.03, 9);
    expect(report.total_samples).toBe(1);
    expect(report.warnings).toEqual([
      expect.stringMatching(/calibration\.json could not be written: ENOSPC/),
      expect.stringMatching(/calibration\.md could not be written: ENOSPC/),
    ]);
    expect(CalibrationReportSchema.safeParse(report).success).toBe(true);
    expect(fs.readdirSync(path.join(dir, "out")).filter((n) => n.startsWith("calibration"))).toEqual([]);
  });

  it("calibrate_critic passes that on", async () => {
    const fixtures_dir = samplesFolder();
    disk.fullFor = (file) => /calibration\.(json|md)$/.test(file);

    const res = await calibrateCriticTool.handler({ fixtures_dir });
    const reply = JSON.parse(res.content[0]!.text as string) as Record<string, unknown>;

    expect(reply.total_cost_usd).toBeCloseTo(0.03, 9);
    expect(reply.warnings).toHaveLength(2);
    expect(CalibrateCriticResultSchema.safeParse(reply).success).toBe(true);
  });

  it("a benchmark returns its result and what it cost, and says that no report was written", async () => {
    disk.fullFor = (file) => /benchmark\.(json|md)$/.test(file);

    const report = await runBenchmark({
      tasks: [
        { task_id: "t1", intent: "i", start_url: "https://example.com", difficulty: "easy", tags: [], eval: { type: "url_match", url_pattern: "example" } },
      ] as never,
      config,
      personas: new Map([["p", persona]]),
      outputDir: path.join(dir, "out"),
      tag: "t",
      execute: async () => ({
        final_url: "https://example.com",
        answer: "",
        getPage: async () => undefined,
        cost_usd: 0.2,
        duration_ms: 1,
        convergence_reason: "goal_met",
        cleanup: async () => undefined,
      }) as never,
    });

    expect(report.total_cost_usd).toBeCloseTo(0.2, 9);
    expect(report.warnings).toHaveLength(2);
    expect(BenchmarkReportSchema.safeParse(report).success).toBe(true);
  });

  it("a benchmark task that ran and could not be evaluated keeps its cost", async () => {
    const report = await runBenchmark({
      tasks: [{ task_id: "t1", intent: "i", start_url: "https://example.com", difficulty: "easy", tags: [], eval: { type: "url_match", url_pattern: "example" } }] as never,
      config,
      personas: new Map([["p", persona]]),
      outputDir: path.join(dir, "out"),
      tag: "t",
      execute: async () => ({
        final_url: "https://example.com",
        answer: "",
        getPage: async () => {
          throw new Error("page.goto: net::ERR_INTERNET_DISCONNECTED");
        },
        cost_usd: 0.2,
        duration_ms: 1,
        convergence_reason: "goal_met",
        cleanup: async () => undefined,
      }) as never,
    });

    expect(report.tasks[0]).toMatchObject({ passed: false, cost_usd: 0.2, error: expect.stringMatching(/ERR_INTERNET_DISCONNECTED/) as string });
    expect(report.total_cost_usd).toBeCloseTo(0.2, 9);
  });
});

describe("a judgement", () => {
  const shot = (): string => {
    const file = path.join(dir, "shot.png");
    fs.writeFileSync(file, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
    return file;
  };

  it("that was paid for is returned, although its copy cannot be saved", async () => {
    const screenshot_path = shot();
    disk.fullFor = (file) => file.endsWith("judge.json");

    const result = await judge({
      capture: { url_input: "https://example.com", url_final: "https://example.com", title: "t", screenshot_path, loaded_at: "2026-12-27T00:00:00.000Z" },
      artifactsRoot: path.join(dir, "judges"),
      customCriteria: [{ id: "clear", label: "Clear", description: "d" }],
      rubrics: [],
      _callVision: async () => ({
        text: JSON.stringify({ verdicts: [{ criterion_id: "clear", score: 7, rationale: "r", evidence: [] }], findings: [], summary: "s" }),
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0.05,
      }),
    });

    expect(result).toMatchObject({ status: "ok", overall_score: 7, cost_usd: 0.05 });
  });

  it("whose folder cannot be made is refused before any model is called", async () => {
    const screenshot_path = shot();
    const model = vi.fn();
    disk.fullFor = (file) => file.includes(`${path.sep}judges`);

    await expect(
      judge({
        capture: { url_input: "https://example.com", url_final: "https://example.com", title: "t", screenshot_path, loaded_at: "2026-12-27T00:00:00.000Z" },
        artifactsRoot: path.join(dir, "judges"),
        _callVision: model,
      }),
    ).rejects.toThrow(/ENOSPC/);
    expect(model).not.toHaveBeenCalled();
  });
});

describe("the words for a full disk", () => {
  it.each([
    "ENOSPC: no space left on device, write",
    "ENOSPC: no space left on device, open '/home/me/.pixelcheck/sees/1/page.png'",
    "EDQUOT: disk quota exceeded, write",
  ])("say what to do, and keep the system's own: %s", (message) => {
    const [first, detail] = describeError(new Error(message)).split("\n");
    expect(first).toMatch(/disk is full/i);
    expect(first).toMatch(/free some space/i);
    expect(detail).toBe(`Detail: ${message}`);
  });

  it("are not used for a page that shows the same words", () => {
    expect(describeError(new Error('Could not read "ENOSPC: no space left on device" on the page'))).not.toMatch(/disk is full/i);
  });
});
