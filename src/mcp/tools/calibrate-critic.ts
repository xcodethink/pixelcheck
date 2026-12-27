/**
 * `calibrate_critic` — run the critic calibration gate against labeled
 * screenshot fixtures and return pass/fail + agreement metrics.
 *
 * Operations / quality tool, not a primitive.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CalibrateCriticResultSchema } from "../../core/result-schema.js";
import { DEFAULT_MODELS } from "../../core/models.js";
import { stampedTextResult, type ToolResult } from "../result.js";
import type { ToolDefinition } from "../registry.js";

const DEFAULT_FIXTURES_DIR = "./tests/fixtures/critic-calibration";
const REPO_URL = "https://github.com/xcodethink/pixelcheck";

const inputSchema = {
  type: "object",
  properties: {
    fixtures_dir: {
      type: "string",
      description:
        "Folder: a PNG and a JSON label file per sample. " +
        `Default: ${DEFAULT_FIXTURES_DIR}, which only a clone of the repository has.`,
    },
    model: { type: "string" },
  },
};

/**
 * Stop before any model call when there is nothing to calibrate against,
 * and say what the folder must hold and where to get samples. The default
 * folder is part of the repository, not the npm package, so an installed
 * PixelCheck called without `fixtures_dir` lands here.
 */
function assertSamplesFolder(dir: string, isDefault: boolean): void {
  let problem: string | undefined;
  if (!fs.existsSync(dir)) problem = "the calibration samples folder does not exist";
  else if (!fs.statSync(dir).isDirectory()) problem = "the calibration samples path is not a folder";
  else if (!fs.readdirSync(dir).some((n) => n.endsWith(".json"))) {
    problem = "the calibration samples folder has no .json label files";
  }
  if (!problem) return;
  throw new Error(
    [
      `${problem} (nothing was sent to the API).`,
      `Folder: ${dir}`,
      "calibrate_critic needs one labeled screenshot per sample: a PNG, and a JSON file with id, description, " +
        "screenshot (the PNG's file name), scenario_goal, instruction and labels (each a dimension with " +
        "min_score and max_score, from 0 to 10).",
      isDefault
        ? `The default folder, ${DEFAULT_FIXTURES_DIR}, exists only in a clone of the PixelCheck repository ` +
          `(${REPO_URL}), which has five samples there. Clone it and pass fixtures_dir with that folder's path, ` +
          "or pass the path of your own folder."
        : `Check the path, or start from the five samples in tests/fixtures/critic-calibration of the ` +
          `PixelCheck repository (${REPO_URL}).`,
    ].join("\n"),
  );
}

async function handler(args: Record<string, unknown>): Promise<ToolResult> {
  const isDefault = typeof args.fixtures_dir !== "string";
  const fixturesDir = isDefault ? DEFAULT_FIXTURES_DIR : (args.fixtures_dir as string);
  assertSamplesFolder(path.resolve(fixturesDir), isDefault);
  const model = typeof args.model === "string" ? args.model : DEFAULT_MODELS.critic;
  const { runCalibration, scoreReport } = await import(
    "../../calibration/runner.js"
  );
  const outDir = path.resolve(`./reports/calibration/mcp_${Date.now()}`);
  const report = await runCalibration({
    fixturesDir: path.resolve(fixturesDir),
    model,
    tag: "mcp",
    outputDir: outDir,
  });
  const gate = scoreReport(report);
  return stampedTextResult("CalibrateCriticResult", CalibrateCriticResultSchema, {
    passed: gate.passed,
    violations: gate.violations,
    mean_agreement: gate.computed.mean_agreement,
    mean_max_distance: gate.computed.mean_max_distance,
    fully_aligned_rate: gate.computed.fully_aligned_rate,
    total_cost_usd: report.total_cost_usd,
    report_dir: outDir,
    ...(report.warnings ? { warnings: report.warnings } : {}),
  });
}

export const calibrateCriticTool: ToolDefinition = {
  name: "calibrate_critic",
  description:
    "Check the model that scores pages against labeled screenshots: pass or fail, and metrics. Needs ANTHROPIC_API_KEY.",
  kind: "meta",
  resultSchema: "CalibrateCriticResult",
  cacheable: false,
  costEstimateUsd: {
    typical: 0.5,
    min: 0.1,
    max: 2.0,
    unit: "per_call",
    notes: "1 vision call per fixture; depends on fixture set size.",
  },
  sideEffects: ["network_egress", "fs_reads", "fs_writes_artifacts"],
  requires: { apiKeys: ["ANTHROPIC_API_KEY"], browser: false },
  inputSchema,
  handler,
};
