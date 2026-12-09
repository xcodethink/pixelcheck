/**
 * `calibrate_critic` without its samples folder.
 *
 * The default folder, ./tests/fixtures/critic-calibration, is part of the
 * repository and not of the npm package, so an installed PixelCheck called
 * without `fixtures_dir` used to fail with a bare ENOENT from deep inside
 * the runner. It now stops before any model call and says what the folder
 * must hold and where to get samples.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const runCalibration = vi.hoisted(() => vi.fn());
vi.mock("../src/calibration/runner.js", () => ({
  runCalibration,
  scoreReport: () => ({
    passed: true,
    violations: [],
    computed: { mean_agreement: 1, mean_max_distance: 0, fully_aligned_rate: 1 },
  }),
}));

import { calibrateCriticTool } from "../src/mcp/tools/calibrate-critic.js";

let cwd: string;
let work: string;

beforeEach(() => {
  runCalibration.mockReset();
  runCalibration.mockResolvedValue({ total_cost_usd: 0 });
  cwd = process.cwd();
  work = fs.mkdtempSync(path.join(os.tmpdir(), "calibrate-folder-"));
  process.chdir(work);
});

afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(work, { recursive: true, force: true });
});

describe("calibrate_critic samples folder", () => {
  it("explains the default folder when it is missing, before any model call", async () => {
    const err = await calibrateCriticTool.handler({}).then(
      () => null,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(Error);
    const lines = err!.message.split("\n");
    expect(lines[0]).toBe("the calibration samples folder does not exist (nothing was sent to the API).");
    expect(lines[1]).toBe(`Folder: ${path.resolve("./tests/fixtures/critic-calibration")}`);
    expect(err!.message).toContain("a PNG, and a JSON file with id, description, screenshot");
    expect(err!.message).toContain("exists only in a clone of the PixelCheck repository");
    expect(err!.message).toContain("https://github.com/xcodethink/pixelcheck");
    expect(runCalibration).not.toHaveBeenCalled();
  });

  it("says what is wrong with a folder that was passed in", async () => {
    const empty = path.join(work, "empty");
    fs.mkdirSync(empty);
    await expect(calibrateCriticTool.handler({ fixtures_dir: empty })).rejects.toThrow(
      /^the calibration samples folder has no \.json label files \(nothing was sent to the API\)\.\nFolder: .*\ncalibrate_critic needs .*\nCheck the path/,
    );
    const file = path.join(work, "a-file.json");
    fs.writeFileSync(file, "{}");
    await expect(calibrateCriticTool.handler({ fixtures_dir: file })).rejects.toThrow(
      /^the calibration samples path is not a folder/,
    );
    expect(runCalibration).not.toHaveBeenCalled();
  });

  it("runs when the folder has label files", async () => {
    const dir = path.join(work, "samples");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "home.json"), "{}");
    const res = await calibrateCriticTool.handler({ fixtures_dir: dir });
    expect(runCalibration).toHaveBeenCalledTimes(1);
    expect(runCalibration.mock.calls[0]![0].fixturesDir).toBe(dir);
    expect(JSON.parse(res.content[0]!.text).passed).toBe(true);
  });
});
