/**
 * `pixelcheck calibrate` from the samples on disk to the gate, with the
 * model's reviews made here: what is counted for the model, what against
 * it, and that a run that measured nothing does not pass.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { runCritic } = vi.hoisted(() => ({ runCritic: vi.fn() }));
vi.mock("../../src/core/critic.js", async (original) => ({
  ...(await original<typeof import("../../src/core/critic.js")>()),
  runCritic,
}));

import { checkIssueExpectations, computeDimensionAgreement, runCalibration, scoreReport } from "../../src/calibration/runner.js";
import { CriticReplyError } from "../../src/core/critic.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
let dir: string;
const sample = (id: string, over: Record<string, unknown> = {}): void =>
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, description: `The ${id} page`, screenshot: "page.png", scenario_goal: "Buy", instruction: "Look at it",
    labels: [{ dimension: "visual_polish", min_score: 4, max_score: 6 }], ...over,
  }));
const review = (score: number, issues: unknown[] = [], costUsd = 0.01) => ({ scores: [{ dimension: "visual_polish", score, justification: "" }], issues, costUsd });
const calibrate = (over = {}) => runCalibration({ fixturesDir: dir, model: "m", tag: "t", outputDir: path.join(dir, "out"), ...over });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "calibration-"));
  fs.writeFileSync(path.join(dir, "page.png"), PNG);
  runCritic.mockReset();
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a calibration run", () => {
  it("passes when the model's scores are where a person put them, and writes both reports", async () => {
    sample("home");
    sample("cart", { expected_issues: { must_flag_any_of: ["Total"] } });
    runCritic.mockResolvedValueOnce(review(5, [{ severity: "critical", description: "The total is missing" }])).mockResolvedValueOnce(review(6));
    const report = await calibrate();
    expect(report).toMatchObject({ total_samples: 2, fully_aligned: 2, mean_agreement: 1, total_cost_usd: 0.02 });
    expect(report).not.toHaveProperty("warnings");
    expect(scoreReport(report)).toMatchObject({ passed: true, violations: [] });
    expect(JSON.parse(fs.readFileSync(path.join(dir, "out", "calibration.json"), "utf8"))).toMatchObject({ total_samples: 2 });
    expect(fs.readFileSync(path.join(dir, "out", "calibration.md"), "utf8")).toContain("| fully aligned | 100.0% (2/2) |");
  });

  it("counts a sample the model could not score against it, with what it cost, and says why", async () => {
    sample("home");
    sample("menu");
    sample("cart");
    runCritic
      .mockResolvedValueOnce(review(5))
      .mockRejectedValueOnce(new CriticReplyError("The model's reply was cut off.\nmore", 0.03))
      .mockRejectedValueOnce("no connection");
    const told: string[] = [];
    const report = await calibrate({ onSampleComplete: (s: { sample_id: string; error?: string }) => told.push(`${s.sample_id}: ${s.error ?? "ok"}`) });
    expect(report.total_cost_usd).toBeCloseTo(0.04, 10);
    expect(report.warnings).toEqual(["2 of 3 samples got no score, which counts as disagreement: The model's reply was cut off."]);
    expect(told).toHaveLength(3);
    expect(told[2]).toMatch(/no connection$/);
    const gate = scoreReport(report);
    expect(gate.passed).toBe(false);
    expect(gate.violations.join("\n")).toMatch(/mean_agreement 0\.333 < 0\.85/);
  });

  it("of no samples at all does not pass", async () => {
    const report = await calibrate();
    expect(report).toMatchObject({ total_samples: 0, mean_agreement: 0 });
    expect(scoreReport(report).passed).toBe(false);
    expect(fs.readFileSync(path.join(dir, "out", "calibration.md"), "utf8")).toContain("| fully aligned | 0.0% (0/0) |");
  });

  it("does not start with a sample file that is not one, and names it", async () => {
    sample("home", { labels: [] });
    await expect(calibrate()).rejects.toThrow(/calibration sample home\.json invalid/);
    expect(runCritic).not.toHaveBeenCalled();
  });
});

describe("how far a score is from the person's", () => {
  it("is measured to the nearer end of the range, on either side", () => {
    const labels = [{ dimension: "visual_polish", min_score: 4, max_score: 6 }];
    const distance = (score: number): number => computeDimensionAgreement(labels, [{ dimension: "visual_polish", score }])[0]!.distance;
    expect([1, 4, 5, 6, 9].map(distance)).toEqual([3, 0, 0, 0, 3]);
  });
});

describe("the gate", () => {
  const report = { total_samples: 4, fully_aligned: 2, mean_agreement: 0.8, mean_max_distance: 2 } as Parameters<typeof scoreReport>[0];

  it("takes each limit that is given, and keeps the usual one for the rest", () => {
    expect(scoreReport(report).violations).toHaveLength(3);
    expect(scoreReport(report, { max_mean_max_distance: 2 }).violations).toHaveLength(2);
    expect(scoreReport(report, { min_mean_agreement: 0.8, max_mean_max_distance: 2, min_fully_aligned_rate: 0.5 })).toMatchObject({ passed: true });
  });

  it("is not switched off by a limit that is not a number", () => {
    const none = { min_mean_agreement: Number.NaN, max_mean_max_distance: Number.NaN, min_fully_aligned_rate: Number.NaN };
    expect(scoreReport(report, none)).toMatchObject({ passed: false });
  });
});

it("an expected finding is not asked for when the list of them is empty", () => {
  expect(checkIssueExpectations({ must_flag_any_of: [] }, [])).toMatchObject({ passed: true });
});
