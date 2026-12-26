/**
 * Over stdio, with a real browser: a `see` call whose arguments do not
 * match its schema captures exactly what the same call without them does,
 * and the reply gains one text block that names them.
 *
 * Real MCP server (dist/, so `npm run build` first), real Chromium, a tall
 * page served from 127.0.0.1.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");

let workspace: string;
let pageServer: http.Server;
let pageUrl: string;
let client: Client;

beforeAll(async () => {
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-arg-check-"));
  pageServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Tall</title><h1>Tall page</h1><div style="height:2000px"></div><p>End.</p>');
  });
  await new Promise<void>((r) => pageServer.listen(0, "127.0.0.1", r));
  pageUrl = `http://127.0.0.1:${(pageServer.address() as { port: number }).port}/`;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env: {
      ...(process.env as Record<string, string>),
      PIXELCHECK_HOME: path.join(workspace, "home"),
      AUDIT_SEES_DIR: path.join(workspace, "sees"),
      PIXELCHECK_ALLOW_PRIVATE: "1",
    },
    cwd: workspace,
    stderr: "ignore",
  });
  client = new Client({ name: "mcp-arg-check", version: "1.0.0" });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close().catch(() => {});
  await new Promise<void>((r) => (pageServer ? pageServer.close(() => r()) : r()));
  if (workspace) fs.rmSync(workspace, { recursive: true, force: true });
});

type Block = { type: string; text?: string };

async function see(args: Record<string, unknown>): Promise<Block[]> {
  const reply = await client.callTool({ name: "see", arguments: { url: pageUrl, ...args } });
  expect(reply.isError).toBeFalsy();
  return reply.content as Block[];
}

/** The result without what differs from run to run (paths and timings), and the size of its picture. */
async function stable(block: Block): Promise<Record<string, unknown>> {
  // Page text is fenced with a token that is new in every reply; the origin
  // and the text inside the fence must still match exactly.
  const text = block.text!.replace(/<<<(UNTRUSTED|END):[0-9a-f]{8}\b/g, "<<<$1:token");
  const result = JSON.parse(text) as Record<string, unknown>;
  delete result.duration_ms;
  delete result.diagnostics;
  const { width, height } = await sharp((result.screenshot as { path: string }).path).metadata();
  result.screenshot = { width, height };
  return result;
}

describe("see over stdio: arguments that do not match the schema", () => {
  it("captures what it captured before, and says which arguments it could not use", async () => {
    const plain = await see({});
    const odd = await see({ viewport_width: 600, full_page: "false", fullPage: false });

    expect(plain.map((b) => b.type)).toEqual(["text"]);
    expect(odd.map((b) => b.type)).toEqual(["text", "text"]);
    expect(await stable(odd[0]!)).toEqual(await stable(plain[0]!));
    // Today's behaviour, unchanged: one side of a viewport is not applied,
    // and a full_page that is not a boolean leaves the default (full page).
    const shot = (await stable(odd[0]!)).screenshot as { width: number; height: number };
    expect(shot.width).toBe(1280);
    expect(shot.height).toBeGreaterThan(2000);

    expect(odd[1]!.text).toBe(
      "Argument check: see ran with these arguments as given, but they do not match its input schema.\n" +
        "- `fullPage` is not a parameter of see and was ignored. Did you mean `full_page`?\n" +
        '- `full_page` must be a boolean (true or false), not the string "false".\n' +
        "- `viewport_width` was given without `viewport_height`, so no viewport was applied. Give both.",
    );
  }, 90_000);
});
