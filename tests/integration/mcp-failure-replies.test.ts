/**
 * Every URL tool, called through its MCP handler against real Chromium,
 * in the two failures a user meets first: the page does not open, and no
 * API key is configured.
 *
 * Each reply must carry `isError: true`, stay within 5,000 characters, and
 * put the reason and the URL (and the screenshot path, when one was taken)
 * in its first 1,000 characters. Before this was fixed, none of these
 * failures set `isError`; `explore_url` replied with 68 characters and no
 * reason, and `compare` with about 15,800.
 *
 * ANTHROPIC_API_KEY is removed for the whole file, so no model is called
 * and nothing is spent.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { buildDefaultRegistry } from "../../src/mcp/server.js";
import { FAILURE_REPLY_MAX_CHARS, type ToolContent, type ToolResult } from "../../src/mcp/result.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";
import { textOf } from "../helpers/reply-text.js";

const ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "PIXELCHECK_HOME",
  "PIXELCHECK_ALLOW_PRIVATE",
  "PIXELCHECK_UNIT_DEADLINE_MS",
] as const;
const savedEnv: Record<string, string | undefined> = {};
let savedCwd: string;
let workspace: string;
let fixture: FixtureServer;
let closedUrl: string;

async function closedPortUrl(): Promise<string> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/`;
}

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.ANTHROPIC_API_KEY;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-failure-replies-"));
  process.env.PIXELCHECK_HOME = path.join(workspace, "home");
  process.env.PIXELCHECK_ALLOW_PRIVATE = "1";
  process.env.PIXELCHECK_UNIT_DEADLINE_MS = "60000";
  // audit_url and explore_url write ./reports relative to the working
  // directory; keep that out of the repository.
  savedCwd = process.cwd();
  process.chdir(workspace);
  fixture = await startFixtureServer();
  closedUrl = await closedPortUrl();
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

/** The arguments each tool needs, with `url` as the page to try. Each
 *  call asks for something that needs the model, so the no-key case
 *  fails for the key and not for something else. */
function argsFor(tool: string, url: string): Record<string, unknown> {
  switch (tool) {
    case "see":
      return { url, goal: "What does the main heading say?" };
    case "act":
      return { url, steps: [{ type: "note", goal: "What does the main heading say?" }] };
    case "extract":
      return { url, instruction: "Return the main heading text." };
    case "judge":
      return { url };
    case "compare":
      return { a: { url }, b: { url } };
    case "diagnose":
      return { url };
    case "audit_url":
      return { url, budget_usd: 0.5 };
    case "explore_url":
      return { url, goal: "Find the main heading.", max_actions: 2, budget_usd: 0.5 };
    default:
      throw new Error(`no arguments for ${tool}`);
  }
}

/** Every screenshot path a parsed reply names. */
function screenshotPaths(parsed: Record<string, unknown>): string[] {
  const out: string[] = [];
  const shot = parsed.screenshot as { path?: string } | null | undefined;
  if (shot?.path) out.push(shot.path);
  if (typeof parsed.screenshot_path === "string") out.push(parsed.screenshot_path);
  for (const side of ["side_a", "side_b"]) {
    const s = parsed[side] as { screenshot?: { path?: string } | null } | undefined;
    if (s?.screenshot?.path) out.push(s.screenshot.path);
  }
  return out;
}

function expectFailureReply(result: ToolResult<ToolContent>, url: string, reason: RegExp): void {
  const body = textOf(result.content[0]);
  expect(result.isError, body.slice(0, 600)).toBe(true);
  expect(body.length).toBeLessThanOrEqual(FAILURE_REPLY_MAX_CHARS);
  const parsed = JSON.parse(body) as Record<string, unknown>;
  expect(typeof parsed.error).toBe("string");
  expect(parsed.error as string).toMatch(reason);
  const head = body.slice(0, 1000);
  expect(head).toContain(JSON.stringify(parsed.error).slice(1, 80));
  expect(head).toContain(url);
  for (const p of screenshotPaths(parsed)) expect(head).toContain(p);
}

const TOOLS = [
  "see",
  "act",
  "extract",
  "judge",
  "compare",
  "diagnose",
  "audit_url",
  "explore_url",
] as const;

const registry = buildDefaultRegistry();

describe("URL tools: the page does not open", () => {
  for (const name of TOOLS) {
    it(`${name} reports isError with the reason first`, async () => {
      const tool = registry.get(name)!;
      const result = await tool.handler(argsFor(name, closedUrl));
      expectFailureReply(result, closedUrl, /ERR_CONNECTION_REFUSED|connect|refused/i);
    }, 90_000);
  }
});

describe("URL tools: no API key", () => {
  for (const name of TOOLS) {
    it(`${name} reports isError and names the missing key`, async () => {
      const tool = registry.get(name)!;
      const url = `${fixture.url}/index.html`;
      const result = await tool.handler(argsFor(name, url));
      expectFailureReply(result, url, /ANTHROPIC_API_KEY|api[ _-]?key/i);
    }, 90_000);
  }
});
