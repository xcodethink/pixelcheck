/**
 * The real `pixelcheck-mcp` process (dist/mcp/server.js, so run
 * `npm run build` first):
 *
 * - `initialize` returns the server instructions;
 * - stderr carries the startup line;
 * - `--version` and `--help` print and exit 0 without serving;
 * - after the installed package.json changes version, the next tool reply
 *   ends with a notice to reconnect. That runs on a copy of the package in
 *   a temporary directory, so the repository's package.json is not touched.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { TOOL_GROUPS } from "../src/mcp/tool-groups.js";
import { serverInstructions } from "../src/mcp/instructions.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_ENTRY = path.join(REPO_ROOT, "dist/mcp/server.js");
const VERSION = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { version: string })
  .version;

let home: string;

beforeAll(() => {
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-startup-home-"));
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function env(): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    PIXELCHECK_HOME: home,
    AUDIT_COST_GUARD_DISABLED: "1",
  };
}

/** Connect a client to `entry`, collecting the server's stderr. */
async function connect(entry: string, more: Record<string, string> = {}): Promise<{ client: Client; stderr: () => string; close: () => Promise<void> }> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...env(), ...more },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const client = new Client({ name: "mcp-startup-e2e", version: "1.0.0" });
  await client.connect(transport);
  return { client, stderr: () => stderr, close: () => client.close() };
}

describe("pixelcheck-mcp handshake and startup", () => {
  it("initialize returns the instructions, and stderr says it is running", async () => {
    const s = await connect(SERVER_ENTRY);
    try {
      expect(s.client.getInstructions()).toBe(serverInstructions());
      expect(s.client.getServerVersion()?.version).toBe(VERSION);
      expect(s.stderr()).toContain(`pixelcheck-mcp ${VERSION} running on stdio, waiting for an MCP client`);
      // Not a terminal: no "run by hand" line.
      expect(s.stderr()).not.toContain("not run by hand");
    } finally {
      await s.close();
    }
  }, 30_000);
});

describe("PIXELCHECK_TOOLS", () => {
  it("offers the groups it names, tells of them, and says how to turn on the others", async () => {
    const s = await connect(SERVER_ENTRY, { PIXELCHECK_TOOLS: "core,tset" });
    try {
      const names = (await s.client.listTools()).tools.map((tool) => tool.name);
      expect(names.sort()).toEqual([...TOOL_GROUPS.core].sort());
      expect(s.client.getInstructions()).not.toMatch(/run_tests|audit_url|judge, compare/);
      expect(s.stderr()).toContain('PIXELCHECK_TOOLS names "tset", which is no tool group, so this server offers the tools of core.');
      const off = (await s.client.callTool({ name: "run_tests", arguments: {} })) as { isError?: boolean; content: Array<{ text: string }> };
      expect(off.isError).toBe(true);
      expect(off.content[0]!.text).toContain("set PIXELCHECK_TOOLS=core,test in the environment of this MCP server");
      // The job tools are there with core alone: a job outlives the server that started it.
      const job = (await s.client.callTool({ name: "job_status", arguments: { job_id: "job_000000000000" } })) as { content: Array<{ text: string }> };
      expect(job.content[0]!.text).toMatch(/job_id/);
    } finally {
      await s.close();
    }
  }, 30_000);
});

describe("a setting it cannot use", () => {
  it("is said on stderr and by list_capabilities, and the server works", async () => {
    const s = await connect(SERVER_ENTRY, { PIXELCHECK_REPLY: "v3" });
    try {
      const { content } = (await s.client.callTool({ name: "list_capabilities", arguments: {} })) as { content: Array<{ text: string }> };
      const said = 'PIXELCHECK_REPLY is "v3", which it does not know, so replies have their usual fields. Its one value is v4: the fields of 4.0.';
      expect((JSON.parse(content[0]!.text) as { warnings: string[] }).warnings).toEqual([said]);
      expect(s.stderr()).toContain(`${said}\n`);
    } finally {
      await s.close();
    }
  }, 30_000);
});

// Each test below starts the server, which took 5.6 s on a macOS Intel
// runner: past vitest's 5 s default, though inside the 20 s spawn timeout.
// They get the 30 s the other tests that start it use.
describe("pixelcheck-mcp command line", () => {
  it("--version prints the version and exits 0", () => {
    const r = spawnSync(process.execPath, [SERVER_ENTRY, "--version"], { env: env(), encoding: "utf8", timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${VERSION}\n`);
    expect(r.stderr).not.toContain("running on stdio");
  }, 30_000);

  it("--help prints the help and exits 0", () => {
    const r = spawnSync(process.execPath, [SERVER_ENTRY, "--help"], { env: env(), encoding: "utf8", timeout: 20_000 });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^pixelcheck-mcp ${VERSION.replace(/\./g, "\\.")}: the PixelCheck MCP server\\.`));
    expect(r.stdout).toMatch(/--version/);
    expect(r.stderr).not.toContain("running on stdio");
  }, 30_000);
});

describe("pixelcheck-mcp after an upgrade it has not been restarted for", () => {
  let pkgDir: string;

  beforeAll(() => {
    // A copy of the installed package: dist/, package.json, and the
    // repository's node_modules linked in (a junction on Windows, which
    // needs no special rights).
    pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-startup-pkg-"));
    fs.cpSync(path.join(REPO_ROOT, "dist"), path.join(pkgDir, "dist"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, "package.json"), path.join(pkgDir, "package.json"));
    fs.symlinkSync(path.join(REPO_ROOT, "node_modules"), path.join(pkgDir, "node_modules"), "junction");
  });

  afterAll(() => {
    fs.rmSync(pkgDir, { recursive: true, force: true });
  });

  it("adds a reconnect notice to the next reply once the installed version differs", async () => {
    const s = await connect(path.join(pkgDir, "dist/mcp/server.js"));
    try {
      const before = (await s.client.callTool({ name: "list_personas", arguments: {} })) as {
        content: Array<{ type: string; text: string }>;
      };
      expect(before.content.some((c) => c.text.includes("is installed, but this server is still"))).toBe(false);

      const pkgPath = path.join(pkgDir, "package.json");
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version: string };
      pkg.version = "99.0.0";
      fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(pkgPath, later, later);

      const after = (await s.client.callTool({ name: "list_personas", arguments: {} })) as {
        content: Array<{ type: string; text: string }>;
      };
      const last = after.content[after.content.length - 1]!;
      expect(last.text).toBe(
        `PixelCheck 99.0.0 is installed, but this server is still ${VERSION}. Reconnect the server to use the installed version (Claude Code: /mcp, then reconnect pixelcheck).`,
      );
      // The tool's own reply is still there, first.
      expect(after.content.length).toBe(before.content.length + 1);
    } finally {
      await s.close();
    }
  }, 30_000);
});
