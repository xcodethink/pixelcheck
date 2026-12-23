/**
 * The real CLI (src/cli.ts under tsx) with a global env file.
 *
 * `~/.pixelcheck/.env` used to load whole, so a variable a scenario reads
 * with `${env.X}` could come from it. Now only PixelCheck's own settings
 * load from it (see tests/global-env-file.test.ts); the project's `.env`
 * still loads whole.
 *
 * Each run uses a temporary directory as HOME with a fake global env file,
 * and an autonomous scenario whose `start_url` is `${env.PROBE_START_URL}`:
 * `run --dry-run` refuses a start_url whose variable is not set, so whether
 * the variable reached the process shows in its output. Nothing is opened.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(REPO_ROOT, "src", "cli.ts");

/** Starting the CLI under tsx takes a few seconds on a slow runner. */
const SPAWN_TIMEOUT_MS = 30_000;

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "global-env-cli-"));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeFile(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A project whose autonomous scenario starts at `${env.PROBE_START_URL}`. */
function project(): string {
  const root = path.join(dir, "project");
  writeFile(path.join(root, "config.yaml"), "project_name: probe\nbase_url: https://probe.example/\n");
  writeFile(
    path.join(root, "scenarios", "probe.yaml"),
    [
      "id: probe-global-env",
      "name: Probe the global env file",
      "priority: P1",
      "mode: autonomous",
      'start_url: "${env.PROBE_START_URL}"',
      "goal: Open the page.",
      "applies_to:",
      "  personas:",
      "    - uk-english-power-desktop",
      "scoring_dimensions:",
      "  - completion",
      "success_criteria:",
      "  - id: loaded",
      "    description: The page loads",
      "    verification: visual",
      "",
    ].join("\n"),
  );
  return root;
}

/** A HOME whose global env file has the API key and the scenario's variable. */
function homeWithGlobalEnv(name: string): string {
  const home = path.join(dir, name);
  writeFile(
    path.join(home, ".pixelcheck", ".env"),
    "ANTHROPIC_API_KEY=sk-ant-fake-for-tests\nPROBE_START_URL=https://probe.example/\n",
  );
  return home;
}

function dryRun(home: string, cwd: string): { status: number | null; output: string } {
  // Only what Node needs to start, so nothing from this machine's own
  // environment or home reaches the run.
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  const r = spawnSync(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), CLI, "run", "--project", project(), "--dry-run", "--no-preflight"],
    { cwd, env, encoding: "utf8", timeout: 60_000 },
  );
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}

describe("the CLI with a global env file", () => {
  it("takes the API key from it, but not a variable a scenario reads", () => {
    const home = homeWithGlobalEnv("home-a");
    const cwd = path.join(dir, "work-a");
    fs.mkdirSync(cwd, { recursive: true });
    const r = dryRun(home, cwd);
    expect(r.output).not.toContain("Missing required environment variables");
    expect(r.output).toContain("start_url uses ${env.PROBE_START_URL}, but that variable is not set");
    expect(r.status).not.toBe(0);
  }, SPAWN_TIMEOUT_MS);

  it("still takes every variable from the project's .env", () => {
    const home = homeWithGlobalEnv("home-b");
    const cwd = path.join(dir, "work-b");
    writeFile(path.join(cwd, ".env"), "PROBE_START_URL=https://probe.example/\n");
    const r = dryRun(home, cwd);
    expect(r.output).toContain("probe-global-env × uk-english-power-desktop");
    expect(r.status).toBe(0);
  }, SPAWN_TIMEOUT_MS);
});
