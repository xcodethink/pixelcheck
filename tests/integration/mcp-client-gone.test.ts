/**
 * `pixelcheck-mcp` ends soon after its client is gone, whatever it is doing,
 * and leaves no browser and no temporary folder of one behind.
 *
 * It used to end only once the call in flight had finished, and a client
 * killed while another process held the other end of the pipe was never
 * noticed.
 *
 * Real MCP server (dist/, so `npm run build` first), real Chromium, and a
 * page server that holds one page open so a call is running when the client
 * goes. macOS and Linux only: the browsers are found by their process
 * groups. tests/mcp-stdin-close.test.ts covers Windows, without a browser.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");
const POSIX = process.platform !== "win32";
/** CI machines are several times slower than a developer's. */
const SLOW = process.env.CI ? 5 : 1;

let workspace: string;
let pageServer: http.Server;
let pagesUrl: string;
let slowHits = 0;
const held = new Set<http.ServerResponse>();
const started = new Set<number>();

beforeAll(async () => {
  if (!POSIX) return;
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-client-gone-")));
  fs.mkdirSync(path.join(workspace, "tmp"));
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
  for (const pid of started) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Gone, as it should be.
    }
  }
  for (const res of held) res.destroy();
  pageServer.closeAllConnections();
  await new Promise<void>((r) => pageServer.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(ms: number, done: () => boolean, what: () => string): Promise<number> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`${what()}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
  return Date.now() - start;
}

const serverEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  PIXELCHECK_HOME: path.join(workspace, "home"),
  AUDIT_SEES_DIR: path.join(workspace, "sees"),
  TMPDIR: path.join(workspace, "tmp"),
  PIXELCHECK_ALLOW_PRIVATE: "1",
  PIXELCHECK_LOG_LEVEL: "error",
  // An audit asks for a key before it opens a page. Nothing answers here.
  ANTHROPIC_API_KEY: "sk-ant-test-not-a-real-key",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
});

/** A server's two streams, and what has come out of it. */
class Connection {
  private out = "";
  private nextId = 1;

  constructor(
    readonly input: Writable,
    output: Readable,
  ) {
    output.on("data", (d) => (this.out += d));
    input.on("error", () => undefined);
  }

  request(method: string, params: object): number {
    const id = this.nextId++;
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  }

  async answered(id: number): Promise<void> {
    await waitUntil(60_000, () => this.out.includes(`"id":${id}`), () => `the reply to request ${id}`);
  }

  async initialize(): Promise<void> {
    await this.answered(
      this.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "mcp-client-gone", version: "0" },
      }),
    );
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  }

  /** Start a call whose page never finishes loading, and wait until its browser asks for the page. */
  async startHeldCall(tool: "see" | "audit_url", serverPid: number): Promise<number[]> {
    const before = slowHits;
    this.request("tools/call", { name: tool, arguments: { url: `${pagesUrl}/slow` } });
    await waitUntil(60_000, () => slowHits > before, () => `${tool} to ask for the page`);
    const groups = browserGroups(serverPid);
    expect(groups.length).toBeGreaterThan(0);
    return groups;
  }
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  at: number;
}

async function startServer(): Promise<{ child: ChildProcess; connection: Connection; exited: Promise<Exit> }> {
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    stdio: ["pipe", "pipe", "ignore"],
    cwd: workspace,
    env: serverEnv(),
  });
  started.add(child.pid!);
  const exited = new Promise<Exit>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal, at: Date.now() })),
  );
  const connection = new Connection(child.stdin!, child.stdout!);
  await connection.initialize();
  return { child, connection, exited };
}

/** The browsers' profiles and artifact folders. */
const tempFolders = (): string[] => fs.readdirSync(path.join(workspace, "tmp"));

describe.skipIf(!POSIX)("a client that closes the server's input", () => {
  it("ends an idle server within 100 ms", async () => {
    const { connection, exited } = await startServer();
    await connection.answered(
      connection.request("tools/call", { name: "see", arguments: { url: `${pagesUrl}/fast` } }),
    );
    await new Promise((r) => setTimeout(r, 200));
    const closedAt = Date.now();
    connection.input.end();
    const exit = await exited;
    expect(exit).toMatchObject({ code: 0, signal: null });
    expect(exit.at - closedAt).toBeLessThan(100 * SLOW);
  }, 90_000);

  for (const tool of ["see", "audit_url"] as const) {
    it(`ends the server within a second while ${tool} is waiting for a page, and leaves no browser or folder`, async () => {
      const { child, connection, exited } = await startServer();
      const groups = await connection.startHeldCall(tool, child.pid!);
      expect(tempFolders()).not.toEqual([]);
      const closedAt = Date.now();
      connection.input.end();
      const exit = await exited;
      expect(exit).toMatchObject({ code: 0, signal: null });
      expect(exit.at - closedAt).toBeLessThan(1_000 * SLOW);
      await waitUntil(500 * SLOW, () => groups.every((g) => !alive(-g)), () => "the browser to be gone");
      expect(tempFolders()).toEqual([]);
    }, 90_000);
  }
});

describe.skipIf(!POSIX)("a client that stops the server with one signal after another", () => {
  it("finds it ended by itself before the kill, with no browser or folder left", async () => {
    const { child, connection, exited } = await startServer();
    const groups = await connection.startHeldCall("audit_url", child.pid!);
    child.kill("SIGINT");
    const term = setTimeout(() => child.kill("SIGTERM"), 100);
    const kill = setTimeout(() => child.kill("SIGKILL"), 500 * SLOW);
    const exit = await exited;
    clearTimeout(term);
    clearTimeout(kill);
    expect(exit).toMatchObject({ code: 130, signal: null });
    await waitUntil(500 * SLOW, () => groups.every((g) => !alive(-g)), () => "the browser to be gone");
    expect(tempFolders()).toEqual([]);
  }, 90_000);
});

describe.skipIf(!POSIX)("a client that is killed", () => {
  /**
   * A client process that starts the server, and this test at the far end
   * of the server's pipes: when the client is killed, stdin stays open.
   */
  const CLIENT = `
    const child = require("node:child_process").spawn(process.execPath, [process.argv[1]], { stdio: [3, 4, "ignore"] });
    process.stdout.write(String(child.pid) + "\\n");
    setInterval(() => {}, 1000);
  `;

  for (const busy of [false, true]) {
    it.each(Array.from({ length: 10 }, (_, i) => i + 1))(`takes the server${busy ? " and the browser of the call in flight" : ""} with it within 3 s, although stdin stays open (%i of 10)`, async () => {
      const client = spawn(process.execPath, ["-e", CLIENT, SERVER_ENTRY], {
        stdio: ["ignore", "pipe", "ignore", "pipe", "pipe"],
        cwd: workspace,
        env: serverEnv(),
      });
      started.add(client.pid!);
      let out = "";
      client.stdout!.on("data", (d) => (out += d));
      await waitUntil(30_000, () => out.includes("\n"), () => "the client to start the server");
      const serverPid = Number(out.trim());
      started.add(serverPid);
      const connection = new Connection(client.stdio[3] as Writable, client.stdio[4] as Readable);
      await connection.initialize();
      const groups = busy ? await connection.startHeldCall("see", serverPid) : [];

      client.kill("SIGKILL");
      await waitUntil(
        3_000 * SLOW,
        () => !alive(serverPid) && groups.every((g) => !alive(-g)),
        () => `the server (alive: ${alive(serverPid)}) and its browser to be gone`,
      );
      connection.input.destroy();
    }, 90_000);
  }
});
