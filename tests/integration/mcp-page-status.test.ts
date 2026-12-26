/**
 * A page that answers 404, read through the MCP tools in real Chromium.
 *
 * The page opens, so the reply says `status: "ok"`; it now also ends with
 * a line saying the page answered 404, which the network log in
 * `diagnostics.network` shows. A page that answered 200 gets no such line.
 *
 * Only tools that need no model are called, and ANTHROPIC_API_KEY is
 * removed for the whole file, so nothing is spent.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { buildDefaultRegistry } from "../../src/mcp/server.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";
import { textOf } from "../helpers/reply-text.js";

const ENV_KEYS = ["ANTHROPIC_API_KEY", "PIXELCHECK_HOME", "PIXELCHECK_ALLOW_PRIVATE"] as const;
const savedEnv: Record<string, string | undefined> = {};
let savedCwd: string;
let workspace: string;
let fixture: FixtureServer;

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.ANTHROPIC_API_KEY;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-page-status-"));
  process.env.PIXELCHECK_HOME = path.join(workspace, "home");
  process.env.PIXELCHECK_ALLOW_PRIVATE = "1";
  savedCwd = process.cwd();
  process.chdir(workspace);
  fixture = await startFixtureServer();
}, 60_000);

afterAll(async () => {
  process.chdir(savedCwd);
  await fixture?.close().catch(() => {});
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(workspace, { recursive: true, force: true });
});

const NOT_FOUND =
  "The page answered HTTP 404 (Not Found). " +
  "The reply describes the page the site sent with that status, not a page that loaded normally.";

describe("page tools on a page that answers 404", () => {
  const registry = buildDefaultRegistry();

  it.each([
    ["see", (url: string) => ({ url })],
    ["act", (url: string) => ({ url, steps: [{ type: "wait", ms: 10 }] })],
  ])("%s says so after the result", async (name, argsFor) => {
    const tool = registry.get(name)!;
    const missing = await tool.handler(argsFor(`${fixture.url}/no-such-page`));
    expect(missing.isError).toBeFalsy();
    expect(JSON.parse(textOf(missing.content[0])).status).toBe("ok");
    expect(missing.content.at(-1)).toEqual({ type: "text", text: NOT_FOUND });

    const found = await tool.handler(argsFor(`${fixture.url}/index.html`));
    expect(found.content).toHaveLength(1);
  }, 90_000);
});
