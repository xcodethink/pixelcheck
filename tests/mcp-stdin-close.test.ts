/**
 * An idle `pixelcheck-mcp` exits on its own when its client closes stdin.
 *
 * Clients stop a stdio server in different ways. On macOS and Linux, Claude
 * Code sends SIGINT, then SIGTERM, then SIGKILL. On Windows it closes stdin
 * and ends the process tree 300 ms later. A server that stopped only on a
 * signal would be killed on Windows instead of shutting down, so this checks
 * the stdin path by itself. After the handshake, with no call in flight,
 * closing stdin must end the process with exit code 0. The time limit is
 * loose because CI machines are slow; locally the server exits a few
 * milliseconds after stdin closes.
 *
 * Runs the built server (dist/, so `npm run build` first). ci.yml runs it on
 * every platform. integration.yml also runs it in a Windows job of its own,
 * because a Windows failure in ci.yml does not fail the run.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");
const EXIT_LIMIT_MS = 5_000;

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stdin-close-test", version: "0" },
  },
});

let home: string;

beforeAll(() => {
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-stdin-close-"));
});

afterAll(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("pixelcheck-mcp and a closed stdin", () => {
  it("exits with code 0 soon after an idle client closes stdin", async () => {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PIXELCHECK_HOME: home, PIXELCHECK_LOG_LEVEL: "error" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on("exit", (code, signal) => resolve({ code, signal })),
    );
    const killer = setTimeout(() => child.kill(), 30_000);
    let poll: NodeJS.Timeout | undefined;
    try {
      child.stdin.write(`${INITIALIZE}\n`);
      const answered = await Promise.race([
        new Promise<boolean>((resolve) => {
          poll = setInterval(() => {
            if (stdout.includes('"serverInfo"')) resolve(true);
          }, 10);
        }),
        exited.then(() => false),
      ]);
      clearInterval(poll);
      expect(answered, `the server exited before the handshake:\n${stderr.slice(-2000)}`).toBe(true);

      const closedAt = Date.now();
      child.stdin.end();
      const { code, signal } = await exited;
      const elapsedMs = Date.now() - closedAt;

      expect(signal, stderr.slice(-2000)).toBeNull();
      expect(code, stderr.slice(-2000)).toBe(0);
      expect(elapsedMs).toBeLessThan(EXIT_LIMIT_MS);
    } finally {
      clearInterval(poll);
      clearTimeout(killer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }, 40_000);
});
