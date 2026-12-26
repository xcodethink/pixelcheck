/**
 * `see` called the way an MCP client calls it: the built `pixelcheck-mcp`
 * (dist/, so `npm run build` first) over stdio, a real Chromium, and a page
 * served from 127.0.0.1.
 *
 * tests/integration/mcp-stdio-e2e.test.ts covers the transport with
 * `list_capabilities`, which opens no browser, and the failure-reply tests
 * call the handlers in-process. This is the one path an agent takes first,
 * end to end: request in over stdin, a browser opens the page, the reply
 * comes back over stdout with the page's title, its text and a screenshot
 * on disk.
 *
 * No API key is set, so nothing is spent.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import sharp from "sharp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");

let workspace: string;
let fixture: FixtureServer;
let client: Client;

beforeAll(async () => {
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-stdio-see-"));
  fixture = await startFixtureServer();
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PIXELCHECK_HOME: path.join(workspace, "home"),
    PIXELCHECK_ALLOW_PRIVATE: "1",
    AUDIT_COST_GUARD_DISABLED: "1",
  };
  delete env.ANTHROPIC_API_KEY;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER_ENTRY],
    env,
    cwd: workspace,
    stderr: "ignore",
  });
  client = new Client({ name: "mcp-stdio-see", version: "1.0.0" });
  await client.connect(transport);
}, 60_000);

afterAll(async () => {
  await client?.close().catch(() => {});
  await fixture?.close().catch(() => {});
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("see over stdio against a real browser", () => {
  it("returns the page's title, text and a screenshot on disk", async () => {
    const res = (await client.callTool({
      name: "see",
      arguments: { url: `${fixture.url}/index.html` },
    })) as { isError?: boolean; content: Array<{ type: string; text: string }> };
    const text = res.content.map((c) => c.text).join("\n");

    expect(res.isError, text.slice(0, 2000)).toBeFalsy();
    const result = JSON.parse(res.content[0]!.text) as {
      status: string;
      title: string;
      url_final: string;
      dom: { summary: string; text_excerpt?: string } | null;
      screenshot: { path: string } | null;
      diagnostics?: { summary?: string; file?: string };
      cost_usd: number;
    };
    expect(result.status).toBe("ok");
    // Page text comes fenced, with the page's origin (src/mcp/page-text.ts).
    const origin = new URL(fixture.url).origin;
    const fence = /^<<<UNTRUSTED:([0-9a-f]{8}) from ([^>]+)>>>([\s\S]*)<<<END:\1>>>$/.exec(result.title);
    expect(fence, result.title).not.toBeNull();
    expect(fence![2]).toBe(origin);
    expect(fence![3]).toBe("AV Fixture — Home");
    expect(result.url_final).toBe(`${fixture.url}/index.html`);
    expect(result.dom?.summary).toContain("AV Fixture Site");
    expect(result.screenshot).not.toBeNull();
    expect(fs.existsSync(result.screenshot!.path)).toBe(true);
    expect((await sharp(result.screenshot!.path).metadata()).width).toBeGreaterThan(0);
    // The reply counts the requests; the file it names lists them.
    expect(result.diagnostics?.summary).toMatch(/^network \d+ request/);
    const full = JSON.parse(fs.readFileSync(result.diagnostics!.file!, "utf8")) as { network?: unknown };
    expect(full.network).toBeDefined();
    expect(result.cost_usd).toBe(0);
  }, 120_000);
});
