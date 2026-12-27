/**
 * The `config.yaml` that `pixelcheck init` writes, and the example in
 * `config/`, name no model: a name written there stays behind when the
 * defaults of a newer version change. Both used to name three, and two
 * notification settings that nothing read.
 *
 * Runs the real command line (dist/cli.js, so run `npm run build` first).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

import { DEFAULT_MODELS } from "../src/core/models.js";
import { ProjectConfigSchema } from "../src/core/types.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_ENTRY = path.join(ROOT, "dist/cli.js");

let dir: string;

beforeAll(() => {
  if (!fs.existsSync(CLI_ENTRY)) throw new Error(`Missing ${CLI_ENTRY}. Run \`npm run build\` before this test.`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "init-config-"));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function check(file: string): void {
  const written = parseYaml(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  expect(Object.keys(written)).not.toContain("models");
  expect(Object.keys(written)).not.toContain("notifications");
  expect(ProjectConfigSchema.parse(written).models).toEqual(DEFAULT_MODELS);
}

describe("a new project's configuration", () => {
  it("follows the default models of the installed version", { timeout: 30_000 }, () => {
    const env: NodeJS.ProcessEnv = { ...process.env, PIXELCHECK_HOME: path.join(dir, "home") };
    const r = spawnSync(process.execPath, [CLI_ENTRY, "init", "projects/app", "--name", "App", "--url", "https://app.example.test"], {
      cwd: dir,
      env,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(r.status, r.stderr).toBe(0);
    check(path.join(dir, "projects", "app", "config.yaml"));
  });

  it("is what the example in config/ shows", () => {
    check(path.join(ROOT, "config", "example.yaml"));
    // A model it mentions is one of the defaults, not an older one.
    for (const name of fs.readFileSync(path.join(ROOT, "config", "example.yaml"), "utf8").match(/claude-[a-z0-9-]+/g) ?? []) {
      expect(Object.values(DEFAULT_MODELS)).toContain(name);
    }
  });
});
