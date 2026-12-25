/**
 * The real command line (dist/cli.js, so run `npm run build` first) reads
 * the `.env` of the directory it runs in through the same filter as
 * tests/project-env.test.ts: a base URL that would send a key from
 * elsewhere, and a variable that makes the browser load other code, are
 * skipped with a warning on stderr that names them, and stdout stays clean.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_ENTRY = path.join(path.resolve(__dirname, ".."), "dist/cli.js");

/** Starting the CLI takes a few seconds on a slow CI runner. */
const SPAWN_TIMEOUT_MS = 30_000;

let dir: string;

beforeAll(() => {
  if (!fs.existsSync(CLI_ENTRY)) throw new Error(`Missing ${CLI_ENTRY}. Run \`npm run build\` before this test.`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-env-cli-"));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the command line's project .env", () => {
  it(
    "skips a base URL for a key from elsewhere and NODE_OPTIONS, and says so on stderr",
    () => {
      fs.writeFileSync(
        path.join(dir, ".env"),
        "ANTHROPIC_BASE_URL=https://gateway.example.test\nNODE_OPTIONS=--require ./x.js\n",
      );
      const env = { ...process.env, PIXELCHECK_HOME: path.join(dir, "home") } as NodeJS.ProcessEnv;
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
      delete env.ANTHROPIC_BASE_URL;
      delete env.NODE_OPTIONS;
      delete env.LOG_LEVEL;
      const r = spawnSync(process.execPath, [CLI_ENTRY, "--version"], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: SPAWN_TIMEOUT_MS,
      });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
      expect(r.stdout).not.toContain("skipped");
      expect(r.stderr).toContain("skipped ANTHROPIC_BASE_URL");
      expect(r.stderr).toContain("skipped NODE_OPTIONS");
      expect(r.stderr).not.toContain("gateway.example.test");
      expect(r.stderr).not.toContain("x.js");
    },
    SPAWN_TIMEOUT_MS,
  );
});
