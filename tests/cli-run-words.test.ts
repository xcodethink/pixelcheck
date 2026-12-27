/**
 * What the real command line (dist/cli.js, so run `npm run build` first)
 * says when a command or a run is not what the person meant. Nothing here
 * starts a browser: each run is a dry run or ends before one.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { stringify } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve(import.meta.dirname, "../dist/bin.js");
const SPAWN_TIMEOUT_MS = 30_000;

let dir: string;
beforeAll(() => {
  if (!fs.existsSync(CLI)) throw new Error(`Missing ${CLI}. Run \`npm run build\` before this test.`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-words-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function pixelcheck(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env, PIXELCHECK_HOME: path.join(dir, "home"), NO_COLOR: "1", FORCE_COLOR: "0" } as NodeJS.ProcessEnv;
  delete env.ANTHROPIC_API_KEY;
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
  return { status, stdout, stderr };
}

/** A project folder with these scenarios, and personas when given. */
function project(name: string, scenarios: object[], personas: object[] = []): string {
  const root = path.join(dir, name);
  const write = (file: string, data: object) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), stringify(data));
  };
  write("config.yaml", { project_name: name, base_url: "https://shop.example" });
  scenarios.forEach((s, i) => write(`scenarios/${i}.yaml`, { name: "Shop", priority: "P1", goal: "Look", ...s }));
  personas.forEach((p, i) => write(`personas/${i}.yaml`, p));
  return name;
}
const steps = [{ id: "open", type: "visit", url: "https://shop.example" }];
const BUNDLED = "uk-english-power-desktop";

describe("a scenario file with a field that is ignored", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("is loaded, and the run says so", () => {
    const folder = project("ignored", [{ id: "shop", applies_to: { personas: [BUNDLED] }, steps: [{ ...steps[0], critcal: true }] }]);
    const { status, stderr } = pixelcheck("run", "--project", folder, "--dry-run", "--no-preflight");
    expect(stderr).toContain('[WARNING] 0.yaml: step "open": `critcal` is not a field of visit and is ignored. Did you mean `critical`?');
    expect(status).toBe(0);
  });
});
