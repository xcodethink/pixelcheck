/**
 * Options of the command line that take a number: one that is not a number
 * is refused before anything runs. Read as "no number", a budget would be
 * no limit on what a run may spend, and a quality gate would let every
 * score pass.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-numbers-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function pixelcheck(...args: string[]) {
  const child = spawnSync(process.execPath, ["--import", "tsx", path.resolve("src/cli.ts"), ...args], {
    encoding: "utf8",
    env: { ...process.env, ANTHROPIC_API_KEY: "", PIXELCHECK_HOME: path.join(dir, "home"), NO_COLOR: "1" },
    timeout: 60_000,
  });
  return { status: child.status, text: `${child.stdout}${child.stderr}` };
}
const RUN = ["run", "--project", "no-such-project"];
const EXPLORE = ["explore", "--url", "https://shop.example/", "--goal", "buy"];

describe("a number option", { timeout: 60_000 }, () => {
  it.each([
    ["a budget with a currency sign", [...RUN, "--budget", "$5"], "--budget <usd>"],
    ["a budget with a decimal comma", [...RUN, "--budget", "0,5"], "--budget <usd>"],
    ["the budget of an exploration in words", [...EXPLORE, "--budget", "five"], "--budget <usd>"],
    ["an empty budget, as an unset variable gives", [...RUN, "--budget", ""], "--budget <usd>"],
    ["the budget of a benchmark with its unit", ["benchmark", "--total-budget", "5usd"], "--total-budget <usd>"],
    ["a quality gate in percent", [...RUN, "--min-score", "70%"], "--min-score <n>"],
    ["a calibration gate in words", ["calibrate", "--min-agreement", "high"], "--min-agreement <n>"],
    ["half a unit at a time", [...RUN, "-j", "2.5"], "--concurrency <n>"],
  ])("%s is refused, and nothing runs", (_name, args, option) => {
    const { status, text } = pixelcheck(...args);
    expect(text).toContain(`${option}' argument`);
    expect(text).toMatch(/is invalid\. It takes a (whole )?number/);
    expect(status).not.toBe(0);
    expect(text).not.toContain("ANTHROPIC_API_KEY");
  });

  it("that is a number is taken, and the run goes on to its next check", () => {
    const { text } = pixelcheck(...RUN, "--budget", "0.50", "--min-score", "7", "-j", "2");
    expect(text).not.toContain("is invalid");
    expect(text).toContain("Project directory not found");
  });
});
