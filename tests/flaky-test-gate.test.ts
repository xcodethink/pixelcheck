/**
 * On CI, a real-browser test that passes only on its retry fails the run.
 *
 * The retry is there to record a trace of what went wrong. It used to turn
 * the run green as well, so a test that failed every other time was
 * noticed by nobody. This runs Playwright with the repository's settings on
 * a test that is unstable on purpose.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(path.dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json")), "cli.js");

let out: string;
beforeEach(() => {
  out = fs.mkdtempSync(path.join(os.tmpdir(), "flaky-gate-"));
});
afterEach(() => {
  fs.rmSync(out, { recursive: true, force: true });
});

async function playwright(ci: boolean): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, FLAKY_FIXTURE_OUT: out, PLAYWRIGHT_HTML_REPORT: path.join(out, "html") };
  delete env.CI;
  if (ci) env.CI = "1";
  const child = spawn(process.execPath, [cli, "test", "-c", "tests/fixtures/flaky/playwright.config.ts"], { cwd: root, env });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  return { code, output };
}

describe("a test that passes only on its retry", () => {
  it("fails the run on CI, and is named", async () => {
    const { code, output } = await playwright(true);
    expect(output).toContain("1 flaky");
    expect(output).toContain("passes only when it is run again");
    expect(code).toBe(1);
  }, 60_000);

  it("is listed, and does not fail the run, on a developer's machine", async () => {
    const { code, output } = await playwright(false);
    expect(output).toContain("1 flaky");
    expect(code).toBe(0);
  }, 60_000);
});
