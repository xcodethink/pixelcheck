/**
 * Cancelling a tool call over stdio stops its work: the browser goes
 * within a second, no model request starts after the cancel, nothing is
 * replied, and a cancelled audit writes no report.
 *
 * Real MCP server (dist/, so `npm run build` first), real Chromium, a page
 * server that can hold a page open, and a stand-in model server reached
 * through ANTHROPIC_BASE_URL that holds every request it gets. macOS and
 * Linux only: the browsers are found by their process groups.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");
const POSIX = process.platform !== "win32";

/** A server that counts requests, can hold them open, and notices when a held one is dropped. */
interface Recorder {
  url: string;
  hits: (pathname?: string) => number;
  dropped: () => number;
  close: () => Promise<void>;
}

async function startRecorder(respond: (pathname: string) => string | null): Promise<Recorder> {
  const hits: string[] = [];
  const held = new Set<http.ServerResponse>();
  let dropped = 0;
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://x").pathname;
    hits.push(pathname);
    // Drain the body so a POST is fully received before it is held.
    req.resume();
    const body = respond(pathname);
    if (body !== null) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
      return;
    }
    held.add(res);
    res.on("close", () => {
      if (held.delete(res)) dropped++;
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    hits: (p) => (p === undefined ? hits.length : hits.filter((h) => h === p).length),
    dropped: () => dropped,
    close: async () => {
      for (const res of held) {
        held.delete(res);
        res.destroy();
      }
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/**
 * Process groups of the browsers `serverPid` launched: its Chromium
 * children, each the leader of its own group. Found by the executable's
 * name rather than the launch marker, so the check means the same on a
 * build without the marker.
 */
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

async function waitUntil(ms: number, done: () => boolean, what: string): Promise<number> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
  return Date.now() - start;
}

/** Files under `dir` (recursively) whose name `match` accepts. */
function filesUnder(dir: string, match: (name: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesUnder(p, match));
    else if (match(entry.name)) out.push(p);
  }
  return out;
}

let workspace: string;
let pages: Recorder;
let model: Recorder;
let client: Client;
let serverPid: number;
const protocolErrors: string[] = [];

beforeAll(async () => {
  if (!POSIX) return;
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-cancel-"));
  pages = await startRecorder((p) =>
    p === "/slow" ? null : "<!doctype html><title>Fast</title><h1>Fast page</h1><p>Text.</p>",
  );
  model = await startRecorder(() => null);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PIXELCHECK_HOME: path.join(workspace, "home"),
    AUDIT_SEES_DIR: path.join(workspace, "sees"),
    PIXELCHECK_ALLOW_PRIVATE: "1",
    AUDIT_COST_GUARD_DISABLED: "1",
    ANTHROPIC_API_KEY: "sk-ant-test-not-a-real-key",
    ANTHROPIC_BASE_URL: model.url,
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env,
    cwd: workspace,
    stderr: "ignore",
  });
  client = new Client({ name: "mcp-cancel", version: "1.0.0" });
  client.onerror = (err) => protocolErrors.push(err.message);
  await client.connect(transport);
  serverPid = transport.pid!;
}, 60_000);

afterAll(async () => {
  if (!POSIX) return;
  await client?.close().catch(() => {});
  await pages?.close().catch(() => {});
  await model?.close().catch(() => {});
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** Start `name`, wait for `ready`, cancel, and return the browsers that were running. */
async function cancelWhen(
  name: string,
  args: Record<string, unknown>,
  ready: () => boolean,
): Promise<{ groups: number[]; settledMs: number }> {
  const controller = new AbortController();
  const call = client.callTool({ name, arguments: args }, CallToolResultSchema, {
    signal: controller.signal,
    timeout: 120_000,
  });
  call.catch(() => undefined);
  await waitUntil(60_000, ready, `${name} to reach the point of cancelling`);
  const groups = browserGroups(serverPid);
  expect(groups.length).toBeGreaterThan(0);
  controller.abort("cancelled by the test");
  await expect(call).rejects.toBeDefined();
  const settledMs = await waitUntil(
    1000,
    () => groups.every((g) => !groupAlive(g)),
    `${name}'s browser to go after the cancel`,
  );
  return { groups, settledMs };
}

describe.skipIf(!POSIX)("cancelling a tool call over stdio", () => {
  it("see: the browser goes within a second of a cancel during navigation, and nothing is replied", async () => {
    const before = pages.hits("/slow");
    const errorsBefore = protocolErrors.length;
    await cancelWhen("see", { url: `${pages.url}/slow` }, () => pages.hits("/slow") > before);
    await waitUntil(1000, () => pages.dropped() > 0, "the held page request to be dropped");
    // A reply sent after the cancel would reach the client as a response
    // to an unknown request.
    await new Promise((r) => setTimeout(r, 1500));
    expect(protocolErrors.slice(errorsBefore)).toEqual([]);
    expect(browserGroups(serverPid)).toEqual([]);
  }, 90_000);

  it("audit_url: a cancel during navigation calls no model and writes no report", async () => {
    const before = pages.hits("/slow");
    const modelBefore = model.hits();
    await cancelWhen("audit_url", { url: `${pages.url}/slow` }, () => pages.hits("/slow") > before);
    await new Promise((r) => setTimeout(r, 3000));
    expect(model.hits()).toBe(modelBefore);
    const reportsDir = path.join(workspace, "reports");
    expect(filesUnder(reportsDir, (n) => n === "audit.json" || n === "audit-explorer.html")).toEqual([]);
  }, 120_000);

  it("audit_url: a cancel while a model request is out aborts it and starts no other", async () => {
    const modelBefore = model.hits();
    const droppedBefore = model.dropped();
    await cancelWhen("audit_url", { url: `${pages.url}/fast` }, () => model.hits() > modelBefore);
    const atCancel = model.hits();
    await waitUntil(1000, () => model.dropped() > droppedBefore, "the model request to be aborted");
    await new Promise((r) => setTimeout(r, 3000));
    expect(model.hits()).toBe(atCancel);
    const reportsDir = path.join(workspace, "reports");
    expect(filesUnder(reportsDir, (n) => n === "audit.json" || n === "audit-explorer.html")).toEqual([]);
  }, 120_000);
});
