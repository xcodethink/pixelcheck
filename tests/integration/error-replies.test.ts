/**
 * Errors that only happen in a real browser reach the caller as a short,
 * actionable first line: no colour codes, no Playwright call log, at most
 * 200 characters, saying what happened and what to do next.
 *
 * The calls go through the real MCP tool handlers and the reply they return
 * (`isError` and the failure JSON), against real Chromium and the fixture
 * site. No model is called.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { buildDefaultRegistry } from "../../src/mcp/server.js";
import type { ToolResult } from "../../src/mcp/result.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

const ENV_KEYS = ["ANTHROPIC_API_KEY", "PIXELCHECK_HOME", "PIXELCHECK_ALLOW_PRIVATE"] as const;
const savedEnv: Record<string, string | undefined> = {};
let workspace: string;
let fixture: FixtureServer;
let closedUrl: string;
const registry = buildDefaultRegistry();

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
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "error-replies-"));
  process.env.PIXELCHECK_HOME = path.join(workspace, "home");
  process.env.PIXELCHECK_ALLOW_PRIVATE = "1";
  fixture = await startFixtureServer();
  closedUrl = await closedPortUrl();
}, 60_000);

afterAll(async () => {
  await fixture?.close().catch(() => {});
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** Call a tool and return its failure reply's `error`, checking the reply's shape. */
async function failure(tool: string, args: Record<string, unknown>): Promise<string> {
  const r: ToolResult = await registry.get(tool)!.handler(args);
  const text = r.content[0]!.text;
  expect(r.isError).toBe(true);
  expect(text).not.toMatch(/\u001b\[/);
  expect(text).not.toMatch(/Call log/);
  const error = String((JSON.parse(text) as { error: unknown }).error);
  const first = error.split("\n")[0]!;
  expect(first.length).toBeLessThanOrEqual(200);
  return error;
}

describe("see", () => {
  it("a host that does not resolve", async () => {
    const error = await failure("see", { url: "https://nope.invalid/", timeout_ms: 15_000 });
    expect(error).toMatch(/^Could not open https:\/\/nope\.invalid\/: the host name does not resolve\. Retrying will not help/);
  }, 30_000);

  it("nothing listening on the port", async () => {
    const error = await failure("see", { url: closedUrl, timeout_ms: 15_000 });
    expect(error.startsWith(`Could not open ${closedUrl}: nothing accepted the connection.`)).toBe(true);
  }, 30_000);

  it("a page that does not finish loading in time", async () => {
    const error = await failure("see", { url: `${fixture.url}/api/slow`, timeout_ms: 500 });
    expect(error).toMatch(/^Opening http:\/\/127\.0\.0\.1:\d+\/api\/slow timed out after 500 ms\. Retry with a larger timeout_ms/);
  }, 30_000);

  it("a negative viewport", async () => {
    const error = await failure("see", { url: `${fixture.url}/index.html`, viewport_width: -5, viewport_height: 600 });
    expect(error).toMatch(/^The viewport is invalid: width and height must be positive whole numbers\./);
  }, 30_000);
});

describe("act", () => {
  it("a click that a cookie banner intercepts names the banner", async () => {
    const error = await failure("act", {
      url: `${fixture.url}/overlay.html`,
      steps: [{ type: "click", selector: "#go", timeout_ms: 1500 }],
    });
    const first = error.split("\n")[0]!;
    // The element is fenced page text, named in the step's error; this one
    // line only says it is there, so it stays within 200 characters.
    expect(first).toMatch(/^step 0 \(click\): Click on #go did not happen: an element named in the step's error is covering it\./);
    expect(first).toMatch(/is covering it\. Dismiss that first/);
  }, 30_000);

  it("a selector that matches nothing", async () => {
    const error = await failure("act", {
      url: `${fixture.url}/index.html`,
      steps: [{ type: "click", selector: "#does-not-exist", timeout_ms: 800 }],
    });
    expect(error).toMatch(/^step 0 \(click\): No element matches #does-not-exist after 800 ms\. Check the selector against dom\.summary/);
  }, 30_000);
});
