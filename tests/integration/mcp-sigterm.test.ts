/**
 * `pixelcheck-mcp` exits on SIGTERM while a browser is open.
 *
 * Playwright listens for SIGTERM while it has a browser open, and its
 * handler closes the browsers without exiting. With a listener present Node
 * no longer ends the process on the signal, and the open stdin kept the
 * server running until it was killed. Now the server exits with 143 once
 * its browsers are closed, within a few seconds, and leaves none running.
 * An idle server still exits at once.
 *
 * Real MCP server (dist/, so `npm run build` first), real Chromium, and a
 * page server that holds one page open so a browser is open when the
 * signal arrives. macOS and Linux only: Windows has no SIGTERM to send, and
 * the browsers are found by their process groups.
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");
const POSIX = process.platform !== "win32";
/** The grace the server gives its browsers, plus room for a slow CI machine. */
const EXIT_LIMIT_MS = 12_000;

let workspace: string;
let pageServer: http.Server;
let pagesUrl: string;
let slowHits = 0;
const held = new Set<http.ServerResponse>();

beforeAll(async () => {
  if (!POSIX) return;
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sigterm-"));
  pageServer = http.createServer((req, res) => {
    if (req.url?.startsWith("/slow")) {
      slowHits++;
      held.add(res);
      res.on("close", () => held.delete(res));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Fast</title><h1>Fast page</h1>");
  });
  await new Promise<void>((r) => pageServer.listen(0, "127.0.0.1", r));
  pagesUrl = `http://127.0.0.1:${(pageServer.address() as { port: number }).port}`;
});

afterAll(async () => {
  if (!POSIX) return;
  for (const res of held) res.destroy();
  pageServer.closeAllConnections();
  await new Promise<void>((r) => pageServer.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** Process groups of the browsers `serverPid` launched (each Chromium leads its own group). */
function browserGroups(serverPid: number): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,args="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const groups: number[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[2]) !== serverPid || m[1] !== m[3]) continue;
    if (/chrom|headless_shell/i.test(m[4]!)) groups.push(Number(m[3]));
  }
  return groups;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(ms: number, done: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface Server {
  child: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  send: (msg: object) => void;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function startServer(): Promise<Server> {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: workspace,
    env: {
      ...process.env,
      PIXELCHECK_HOME: path.join(workspace, "home"),
      AUDIT_SEES_DIR: path.join(workspace, "sees"),
      PIXELCHECK_ALLOW_PRIVATE: "1",
      PIXELCHECK_LOG_LEVEL: "error",
    },
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const send = (msg: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
  send({
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcp-sigterm", version: "0" } },
  });
  await waitUntil(30_000, () => out.includes('"serverInfo"'), `the handshake:\n${err.slice(-2000)}`);
  send({ method: "notifications/initialized" });
  return { child, stdout: () => out, stderr: () => err, send, exited };
}

/** Send SIGTERM and wait for the exit, or fail and kill the server after the limit. */
async function terminate(server: Server): Promise<{ code: number | null; ms: number }> {
  const start = Date.now();
  server.child.kill("SIGTERM");
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), EXIT_LIMIT_MS)));
  const result = await Promise.race([server.exited, timedOut]);
  clearTimeout(timer);
  if (result === "timeout") {
    server.child.kill("SIGKILL");
    await server.exited;
    throw new Error(`the server was still running ${EXIT_LIMIT_MS} ms after SIGTERM`);
  }
  return { code: result.code, ms: Date.now() - start };
}

describe.skipIf(!POSIX)("pixelcheck-mcp and SIGTERM", () => {
  it("exits with 143 while a browser is open, and leaves no browser running", async () => {
    const server = await startServer();
    const before = slowHits;
    server.send({ id: 2, method: "tools/call", params: { name: "see", arguments: { url: `${pagesUrl}/slow` } } });
    await waitUntil(60_000, () => slowHits > before, `the browser to ask for the page:\n${server.stderr().slice(-2000)}`);
    const groups = browserGroups(server.child.pid!);
    expect(groups.length).toBeGreaterThan(0);

    const { code } = await terminate(server);

    expect(code).toBe(143);
    await waitUntil(2_000, () => groups.every((g) => !groupAlive(g)), "the browsers to be gone after the exit");
  });

  it("exits at once when idle after a call", async () => {
    const server = await startServer();
    server.send({ id: 2, method: "tools/call", params: { name: "see", arguments: { url: `${pagesUrl}/fast` } } });
    await waitUntil(60_000, () => server.stdout().includes('"id":2'), `the see reply:\n${server.stderr().slice(-2000)}`);

    const { code, ms } = await terminate(server);

    expect(code).toBe(143);
    expect(ms).toBeLessThan(2_000);
  });
});
