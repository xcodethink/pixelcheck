/**
 * How much of a model's context PixelCheck uses.
 *
 * The descriptions of all tools are sent to the model in every session, and
 * a reply to `see` or `act` with every call, so both have a limit here. A
 * change that goes past one either says the same in fewer characters or
 * raises the limit as a decision of its own, with the reason in its commit.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("../src/core/primitives/see.js", async (original) => ({
  ...(await original<typeof import("../src/core/primitives/see.js")>()),
  see: vi.fn(),
}));
vi.mock("../src/core/primitives/act.js", async (original) => ({
  ...(await original<typeof import("../src/core/primitives/act.js")>()),
  act: vi.fn(),
}));

import { act } from "../src/core/primitives/act.js";
import { see } from "../src/core/primitives/see.js";
import { INSTRUCTIONS_MAX, serverInstructions } from "../src/mcp/instructions.js";
import { toMcpTool } from "../src/mcp/annotations.js";
import { ALL_TOOLS } from "../src/mcp/server.js";
import { actTool } from "../src/mcp/tools/act.js";
import { seeTool } from "../src/mcp/tools/see.js";
import { TOOL_GROUPS } from "../src/mcp/tool-groups.js";
import { textOf } from "./helpers/reply-text.js";

/** All tools as `tools/list` sends them, in characters of JSON. */
const TOOL_LIST_MAX = 28_609;
/** The same for `PIXELCHECK_TOOLS=core`. */
const CORE_LIST_MAX = 14_217;
/** A `see` reply for an ordinary page: a few requests, cookies and storage keys. */
const SEE_REPLY_MAX = 1_700;
/** The same page after two steps. */
const ACT_REPLY_MAX = 1_850;
/** What a page with hundreds of requests, cookies and keys may add to that. */
const HEAVY_PAGE_EXTRA = 1_500;

let dir: string;
let savedMode: string | undefined;
beforeEach(() => {
  // As long as a real folder name, so the path counts as it does in use.
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "context-size-")), "2026-12-26T10-00-00-000Z-abc123");
  savedMode = process.env.PIXELCHECK_DIAGNOSTICS;
  delete process.env.PIXELCHECK_DIAGNOSTICS;
});
afterEach(() => {
  if (savedMode !== undefined) process.env.PIXELCHECK_DIAGNOSTICS = savedMode;
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

function page(n: { requests: number; failed: number; cookies: number; keys: number }) {
  const url = "https://shop.example/dashboard";
  return {
    schema_version: "3.0.0",
    url_input: url,
    url_final: url,
    title: "Dashboard - Demo App",
    status: "ok" as const,
    dom: {
      interactive_count: 6,
      headings: ["h1: Dashboard", "h2: Revenue", "h2: Orders"],
      summary:
        "[Headings]\nh1: Dashboard\nh2: Revenue\nh2: Orders\n\n[Interactive Elements] (6)\n" +
        '<a href="https://shop.example/">"Home"\n<a href="https://shop.example/orders">"Orders"\n' +
        '<input#q type="search" placeholder="Search orders">\n<button#export type="button">"Export CSV"\n' +
        '<select#range type="select-one">"Last 30 days" options: 4\n<button type="button">"Open report"',
      text_excerpt: "Total revenue this month | $48,210\nOrders | 1,204\nRefunds | 12\n" + "Order 1042 shipped to Lisbon. ".repeat(8),
    },
    console: { errors_count: 0, errors: [] },
    screenshot: { path: path.join(dir, "screenshot.png"), sha256: "a".repeat(64), bytes: 48_213, width: 1280, height: 1420 },
    layout: { viewport_width: 1280, scroll_width: 1280, horizontal_overflow: false },
    persona_id: "see-default-desktop",
    artifacts_dir: dir,
    cost_usd: 0,
    duration_ms: 2538,
    diagnostics: {
      collected_at: "always" as const,
      popups: [],
      network: {
        request_count: n.requests,
        failure_count: n.failed,
        requests: Array.from({ length: n.requests - n.failed }, (_, i) => ({
          url: `https://shop.example/assets/chunk-${i}-${"x".repeat(20)}.js`,
          method: "GET",
          resource_type: "script",
          status: 200,
          duration_ms: 12,
          size_bytes: 1200,
          from_cache: false,
        })),
        failures: Array.from({ length: n.failed }, (_, i) => ({
          url: `https://tracker.example/pixel/${i}?${"q".repeat(400)}`,
          method: "GET",
          resource_type: "image",
          error_text: "net::ERR_NAME_NOT_RESOLVED",
        })),
      },
      cookies: Array.from({ length: n.cookies }, (_, i) => ({
        name: `cookie_${i}`, value: "[REDACTED]", domain: "shop.example", path: "/", expires: -1, http_only: true, secure: true,
      })),
      storage: {
        local_storage: Object.fromEntries(Array.from({ length: n.keys }, (_, i) => [`key_${i}`, "[REDACTED:10]"])),
        session_storage: {},
        local_storage_keys: n.keys,
        session_storage_keys: 0,
      },
      performance: {
        lcp_ms: 640, cls: 0, inp_ms: null, fcp_ms: 300, ttfb_ms: 20, dom_content_loaded_ms: 500, load_ms: 812,
        resources: { total: 23, script: 21, stylesheet: 0, image: 0, xhr_or_fetch: 1 }, transfer_bytes: 1000, window_ms: 2000,
      },
    },
  };
}

const ORDINARY = { requests: 23, failed: 0, cookies: 4, keys: 3 };
const HEAVY = { requests: 500, failed: 40, cookies: 200, keys: 200 };

async function seeReply(n: typeof ORDINARY): Promise<number> {
  fs.mkdirSync(dir, { recursive: true });
  vi.mocked(see).mockResolvedValueOnce({ ...page(n), loaded_at: "2026-12-26T10:00:00.000Z", note: null } as never);
  const res = await seeTool.handler({ url: "https://shop.example/dashboard" });
  return res.content.map(textOf).join("\n").length;
}

async function actReply(n: typeof ORDINARY): Promise<number> {
  fs.mkdirSync(dir, { recursive: true });
  vi.mocked(act).mockResolvedValueOnce({
    ...page(n),
    started_at: "2026-12-26T10:00:00.000Z",
    finished_at: "2026-12-26T10:00:03.000Z",
    engine: "playwright",
    steps: [
      { index: 0, type: "fill", status: "ok", duration_ms: 20, cost_usd: 0 },
      { index: 1, type: "click", status: "ok", duration_ms: 30, cost_usd: 0 },
    ],
  } as never);
  const res = await actTool.handler({ url: "https://shop.example/dashboard", steps: [] });
  return res.content.map(textOf).join("\n").length;
}

const sizeOf = (tools: typeof ALL_TOOLS): number => tools.reduce((sum, tool) => sum + JSON.stringify(toMcpTool(tool)).length, 0);

describe("context used by PixelCheck", () => {
  it(`all tool descriptions fit in ${TOOL_LIST_MAX} characters`, () => {
    expect(sizeOf(ALL_TOOLS)).toBeLessThanOrEqual(TOOL_LIST_MAX);
  });

  it(`those of the core group fit in ${CORE_LIST_MAX}`, () => {
    const core: readonly string[] = TOOL_GROUPS.core;
    const tools = ALL_TOOLS.filter((tool) => core.includes(tool.name));
    expect(tools).toHaveLength(core.length);
    expect(sizeOf(tools)).toBeLessThanOrEqual(CORE_LIST_MAX);
  });

  it(`the server instructions fit in ${INSTRUCTIONS_MAX} characters`, () => {
    expect(serverInstructions().length).toBeLessThanOrEqual(INSTRUCTIONS_MAX);
  });

  it("a reply describing an ordinary page fits its limit", async () => {
    expect(await seeReply(ORDINARY)).toBeLessThanOrEqual(SEE_REPLY_MAX);
    expect(await actReply(ORDINARY)).toBeLessThanOrEqual(ACT_REPLY_MAX);
  });

  it("a page with hundreds of requests, cookies and keys adds little to it", async () => {
    expect(await seeReply(HEAVY)).toBeLessThanOrEqual(SEE_REPLY_MAX + HEAVY_PAGE_EXTRA);
    expect(await actReply(HEAVY)).toBeLessThanOrEqual(ACT_REPLY_MAX + HEAVY_PAGE_EXTRA);
  });
});
