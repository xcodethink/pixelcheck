/**
 * Contract: when a URL tool rejects its arguments or its address, the
 * reply's first line has no colour codes, is at most 200 characters, and
 * says what to do next. The handlers are the real ones; `thrownToolError`
 * is what the MCP server sends for a handler that throws. No browser runs:
 * every case here is rejected before one would start.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";

import { thrownToolError } from "../src/mcp/server.js";
import { seeTool } from "../src/mcp/tools/see.js";
import { auditUrlTool } from "../src/mcp/tools/audit-url.js";
import { exploreUrlTool } from "../src/mcp/tools/explore-url.js";
import { extractTool } from "../src/mcp/tools/extract.js";
import { actTool } from "../src/mcp/tools/act.js";
import { diagnoseTool } from "../src/mcp/tools/diagnose.js";
import { judgeTool } from "../src/mcp/tools/judge.js";
import { compareTool } from "../src/mcp/tools/compare.js";
import type { ToolDefinition } from "../src/mcp/registry.js";
import type { ToolContent } from "../src/mcp/result.js";

const URL_TOOLS: Array<{ name: string; tool: ToolDefinition<ToolContent>; args: (url: unknown) => Record<string, unknown> }> = [
  { name: "see", tool: seeTool, args: (url) => ({ url }) },
  { name: "audit_url", tool: auditUrlTool, args: (url) => ({ url }) },
  { name: "explore_url", tool: exploreUrlTool, args: (url) => ({ url, goal: "x" }) },
  { name: "extract", tool: extractTool, args: (url) => ({ url }) },
  { name: "act", tool: actTool, args: (url) => ({ url, steps: [] }) },
  { name: "diagnose", tool: diagnoseTool, args: (url) => ({ url }) },
  { name: "judge", tool: judgeTool, args: (url) => ({ url, rubrics: ["visual_hierarchy"] }) },
  { name: "compare", tool: compareTool, args: (url) => ({ a: { url }, b: { url } }) },
];

const LONG_FILE_URL = `file:///Users/someone/projects/${"nested-folder/".repeat(12)}landing-page.html`;

/** Call the handler; return the reply the server would send for its throw. */
async function reply(entry: (typeof URL_TOOLS)[number], url: unknown): Promise<{ text: string; isError: boolean }> {
  try {
    await entry.tool.handler(entry.args(url));
  } catch (err) {
    const r = thrownToolError(entry.name, err);
    return { text: r.content[0]!.text, isError: r.isError === true };
  }
  throw new Error(`${entry.name} accepted ${String(url)}`);
}

function firstLineOf(text: string): string {
  return text.split("\n")[0]!;
}

beforeEach(() => {
  delete process.env.PIXELCHECK_ALLOW_PRIVATE;
});
afterEach(() => {
  delete process.env.PIXELCHECK_ALLOW_PRIVATE;
});

describe("every URL tool: first line of a rejected call", () => {
  const CASES: Array<[string, unknown]> = [
    ["a long file:// address", LONG_FILE_URL],
    ["a javascript: address", "javascript:alert(document.cookie)"],
    ["another spelling of this machine", "http://app.localhost:3000/admin"],
    ["a private address", "http://10.0.0.5/internal"],
    ["a cloud metadata address", "http://169.254.169.254/latest/meta-data/"],
    ["an unparseable address", "not a url at all"],
    ["a number instead of a string", 123],
  ];
  for (const entry of URL_TOOLS) {
    for (const [label, url] of CASES) {
      it(`${entry.name}: ${label}`, async () => {
        const r = await reply(entry, url);
        expect(r.isError).toBe(true);
        const first = firstLineOf(r.text);
        expect(first.length).toBeLessThanOrEqual(200);
        expect(r.text).not.toMatch(/\u001b\[/);
        expect(first.startsWith(`${entry.name} failed: `)).toBe(true);
      });
    }
  }
});

describe("what the reply says", () => {
  const see = URL_TOOLS[0]!;

  it("file://: a command to serve the folder and the address to open, which needs no setting", async () => {
    const r = await reply(see, "file:///Users/someone/site/index.html");
    expect(firstLineOf(r.text)).toMatch(/local files are not opened; a retry fails the same way\. Serve the folder over http/);
    expect(r.text).toContain("python3 -m http.server 8000 --bind 127.0.0.1");
    expect(r.text).toContain("http://127.0.0.1:8000/index.html");
    expect(r.text).not.toMatch(/PIXELCHECK_ALLOW_PRIVATE/);
  });

  it("another scheme: no local-file advice", async () => {
    const r = await reply(see, "javascript:alert(1)");
    expect(firstLineOf(r.text)).toMatch(/only http and https addresses are opened, not "javascript:"\. Pass an http\(s\) URL\./);
    expect(r.text).not.toMatch(/local file|http\.server/);
  });

  it("another spelling of this machine: the address that works, and no setting", async () => {
    const r = await reply(see, "http://0.0.0.0:3000/");
    expect(firstLineOf(r.text)).toMatch(/0\.0\.0\.0 and \[::\] are not opened as a page address; use 127\.0\.0\.1 with the same port/);
    expect(r.text).not.toMatch(/PIXELCHECK_ALLOW_PRIVATE/);
  });

  it("a private address: the setting, and that the client must restart for it", async () => {
    const r = await reply(see, "http://10.0.0.5/");
    expect(firstLineOf(r.text)).toMatch(/private network addresses are blocked by default; a retry fails until allowed/);
    expect(r.text.split("\n")[1]).toMatch(/PIXELCHECK_ALLOW_PRIVATE=1[\s\S]*restart the MCP client/);
  });

  it("a wrong type is called a wrong type, not missing", async () => {
    const r = await reply(see, 123);
    expect(r.text).toBe(
      "see failed: Invalid arguments: `url` must be a string, not a number. Fix the call; sending it again unchanged fails the same way.",
    );
  });

  it("a missing argument and an empty one are told apart", async () => {
    expect((await reply(see, undefined)).text).toMatch(/`url` is required \(a string\)/);
    expect((await reply(see, "")).text).toMatch(/`url` must not be empty/);
  });
});
