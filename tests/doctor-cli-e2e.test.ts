/**
 * The real `pixelcheck doctor` (dist/cli.js, so run `npm run build`
 * first), with no API key and a temporary PixelCheck home:
 *
 * - `--for mcp` exits 0 because the MCP page tools need no key, while the
 *   report still marks the audit part as not ready;
 * - without `--for`, the missing key fails the run (exit 1);
 * - an unknown `--for` value exits 2;
 * - the handshake check starts the built MCP server and lists its tools.
 *
 * Browser and network checks are skipped so the test needs neither a
 * downloaded browser nor network access.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_ENTRY = path.join(REPO_ROOT, "dist/cli.js");
const DOCTOR_MODULE = path.join(REPO_ROOT, "dist/commands/doctor.js");

/**
 * Each test starts the CLI, which takes a few seconds on a slow CI runner
 * (about 3 s on macOS Intel), more than vitest's 5 s default allows for two.
 */
const SPAWN_TIMEOUT_MS = 30_000;

let dir: string;
let home: string;

beforeAll(() => {
  for (const f of [CLI_ENTRY, DOCTOR_MODULE]) {
    if (!fs.existsSync(f)) throw new Error(`Missing ${f}. Run \`npm run build\` before this test.`);
  }
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-cli-e2e-"));
  home = path.join(dir, "home");
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function doctor(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env, PIXELCHECK_HOME: home, AUDIT_COST_GUARD_DISABLED: "1" } as NodeJS.ProcessEnv;
  delete env.ANTHROPIC_API_KEY;
  const r = spawnSync(process.execPath, [CLI_ENTRY, "doctor", "--skip-network", "--skip-browser", ...args], {
    cwd: dir,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("pixelcheck doctor, without an API key", () => {
  it("--for mcp exits 0 and reports the page tools ready and audits not ready", () => {
    const r = doctor("--for", "mcp");
    expect(r.stderr).not.toContain("unknown option");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("MCP page tools");
    expect(r.stdout).toContain("Audits and model calls");
    expect(r.stdout).toContain("[FAIL] ANTHROPIC_API_KEY: not set");
    const [pageTools, audits] = r.stdout.split("Audits and model calls");
    expect(pageTools).toContain("  Ready.");
    expect(audits).toContain("  Not ready: 1 blocking failure(s).");
  }, SPAWN_TIMEOUT_MS);

  it("without --for, the missing key fails the run", () => {
    expect(doctor().status).toBe(1);
  }, SPAWN_TIMEOUT_MS);

  it("--for all, the missing key fails the run", () => {
    expect(doctor("--for", "all").status).toBe(1);
  }, SPAWN_TIMEOUT_MS);

  it("rejects an unknown --for value with exit 2", () => {
    const r = doctor("--for", "audit");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--for takes "all" or "mcp"');
  }, SPAWN_TIMEOUT_MS);
});

describe("the MCP handshake check", () => {
  it("starts the built server and lists its tools", async () => {
    const saved = process.env.PIXELCHECK_HOME;
    process.env.PIXELCHECK_HOME = home;
    try {
      const { mcpHandshakeProbe } = (await import(DOCTOR_MODULE)) as {
        mcpHandshakeProbe: () => Promise<{ version: string; tools: number }>;
      };
      const version = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
        version: string;
      }).version;
      const res = await mcpHandshakeProbe();
      expect(res.version).toBe(version);
      expect(res.tools).toBeGreaterThan(10);
    } finally {
      if (saved === undefined) delete process.env.PIXELCHECK_HOME;
      else process.env.PIXELCHECK_HOME = saved;
    }
  }, 30_000);

  it("reports a missing server file without starting anything", async () => {
    const { mcpHandshakeProbe } = (await import(DOCTOR_MODULE)) as {
      mcpHandshakeProbe: (entry: string) => Promise<unknown>;
    };
    await expect(mcpHandshakeProbe(path.join(dir, "no-such-server.js"))).rejects.toThrow(
      /server file is missing/,
    );
  });
});
