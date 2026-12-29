/**
 * The real MCP server (dist/, so `npm run build` first) with an MCP client
 * on it, a home folder of its own, and what a test needs to watch it by.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import type { SessionRecord } from "../../src/core/session/records.js";
import type { ToolContent } from "../../src/mcp/result.js";
import { textOf } from "./reply-text.js";

const SERVER = path.resolve("dist/mcp/server.js");

export interface Reply {
  isError: boolean;
  /** The text of every block of the reply, images left out. */
  texts: string[];
  /** The first block, parsed; undefined when it is not JSON. */
  json: any;
  ms: number;
}

export interface RealServer {
  client: Client;
  pid: number;
  call: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<Reply>;
  /** Everything the server has written to stderr: its log. */
  log: () => string;
  /** The records of its sessions, which name their browsers. */
  records: () => SessionRecord[];
  close: () => Promise<void>;
  /** End it with SIGKILL, as a crash or the system would. */
  kill: () => void;
}

function parsed(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return undefined;
  }
}

/** Start a server that keeps its files in `home`, in the project `cwd`. No key: nothing here can reach a model. */
export async function startRealServer(home: string, env: Record<string, string> = {}, cwd?: string): Promise<RealServer> {
  if (!fs.existsSync(SERVER)) throw new Error(`Missing ${SERVER}. Run \`npm run build\` before this test.`);
  const all: Record<string, string> = { ...(process.env as Record<string, string>), PIXELCHECK_HOME: home, ...env };
  delete all.ANTHROPIC_API_KEY;
  delete all.ANTHROPIC_BASE_URL;
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: all, stderr: "pipe", cwd });
  let log = "";
  transport.stderr?.on("data", (chunk) => (log += String(chunk)));
  const client = new Client({ name: "real-server", version: "1.0.0" });
  await client.connect(transport);
  const pid = transport.pid!;
  return {
    client,
    pid,
    log: () => log,
    call: async (name, args, signal) => {
      const at = performance.now();
      const reply = await client.callTool({ name, arguments: args }, CallToolResultSchema, { timeout: 300_000, signal });
      const texts = (reply.content as ToolContent[]).filter((c) => c.type === "text").map(textOf);
      return { isError: reply.isError === true, texts, json: parsed(texts[0]), ms: performance.now() - at };
    },
    records: () => {
      const dir = path.join(home, "run");
      if (!fs.existsSync(dir)) return [];
      return fs
        .readdirSync(dir)
        .filter((n) => n.endsWith(".json"))
        .flatMap((n) => {
          try {
            return [JSON.parse(fs.readFileSync(path.join(dir, n), "utf-8")) as SessionRecord];
          } catch (err) {
            // The session ended between the two looks, and its file went with it.
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw err;
          }
        })
        .filter((r) => r.owner.pid === pid);
    },
    close: async () => void (await client.close().catch(() => undefined)),
    kill: () => void process.kill(pid, "SIGKILL"),
  };
}

export async function waitUntil(ms: number, done: () => boolean, what: string): Promise<number> {
  const start = performance.now();
  while (!done()) {
    if (performance.now() - start > ms) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
  return performance.now() - start;
}
