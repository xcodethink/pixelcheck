/**
 * A tool reply must not carry the session a page just set up.
 *
 * `act` signs in on a fixture page that sets eight session cookies (most of
 * them under names that say nothing about being a session: `sid`,
 * `connect.sid`, `PHPSESSID`), three storage entries, and loads an address
 * with a token in it. None of those values may appear in the result or in
 * the MCP reply, which go to the calling model and its transcript.
 *
 * Measured before the fix: the three cookies above, all three storage
 * values and the token in the request address were returned as they were.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { act, type ActStep } from "../../src/core/primitives/act.js";
import { buildDefaultRegistry } from "../../src/mcp/server.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";
import { textOf } from "../helpers/reply-text.js";

const COOKIE_NAMES = ["app_session", "sid", "connect.sid", "PHPSESSID", "JSESSIONID", "access_token", "csrftoken", "remember_token"];
const COOKIE_VALUES = COOKIE_NAMES.map((n) => `wbx-cookie-${n.replace(".", "-")}-4d1e`);
const OTHER_VALUES = ["wbx-storage-profile-4d1e", "wbx-storage-cart-4d1e", "wbx-storage-draft-4d1e", "wbx-url-token-4d1e"];

const STEPS: ActStep[] = [
  { type: "fill", selector: "#email", value: "someone@example.com" },
  { type: "fill", selector: "#password", value: "not-a-real-password" },
  { type: "click", selector: "#submit" },
  { type: "wait_for", selector: "#loaded", state: "visible" },
];

const ENV_KEYS = ["PIXELCHECK_HOME", "PIXELCHECK_ALLOW_PRIVATE", "AUDIT_ACTS_DIR", "AUDIT_RESULT_CACHE_DISABLED"] as const;
const savedEnv: Record<string, string | undefined> = {};
let fixture: FixtureServer;
let workspace: string;

beforeAll(async () => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "whitebox-act-redaction-"));
  process.env.PIXELCHECK_HOME = path.join(workspace, "home");
  process.env.PIXELCHECK_ALLOW_PRIVATE = "1";
  process.env.AUDIT_ACTS_DIR = path.join(workspace, "acts");
  process.env.AUDIT_RESULT_CACHE_DISABLED = "1";
  fixture = await startFixtureServer();
}, 60_000);

afterAll(async () => {
  await fixture?.close().catch(() => {});
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fs.rmSync(workspace, { recursive: true, force: true });
});

function leaks(text: string): string[] {
  return [...COOKIE_VALUES, ...OTHER_VALUES].filter((v) => text.includes(v));
}

describe("act after a sign-in", () => {
  it("reports the eight session cookies by name with no value", async () => {
    const r = await act({
      url: `${fixture.url}/sign-in.html`,
      steps: STEPS,
      artifactsRoot: path.join(workspace, "acts-direct"),
    });
    expect(r.error).toBeUndefined();
    const cookies = r.diagnostics?.cookies ?? [];
    expect(cookies.map((c) => c.name).sort()).toEqual([...COOKIE_NAMES].sort());
    for (const c of cookies) expect(c.value, c.name).toBe("[REDACTED]");
    expect(r.diagnostics?.storage?.local_storage).toEqual({
      profile: `[REDACTED:${'{"name":"wbx-storage-profile-4d1e"}'.length}]`,
      cart: `[REDACTED:${"wbx-storage-cart-4d1e".length}]`,
    });
    expect(r.diagnostics?.storage?.session_storage).toEqual({
      draft: `[REDACTED:${"wbx-storage-draft-4d1e".length}]`,
    });
    const request = r.diagnostics?.network?.requests.find((q) => q.url.includes("/api/items"));
    expect(request?.url).toContain("access_token=[redacted]&page=2");
    expect(leaks(JSON.stringify(r))).toEqual([]);
  }, 60_000);

  it("keeps the values out of the MCP reply", async () => {
    const tool = buildDefaultRegistry().get("act")!;
    const reply = await tool.handler({ url: `${fixture.url}/sign-in.html`, steps: STEPS, diagnostics: "full" });
    const text = JSON.stringify(reply);
    expect(text).toContain("PHPSESSID");
    expect(leaks(text)).toEqual([]);
  }, 60_000);

  it("keeps the values out of the default reply and of the file it names", async () => {
    const tool = buildDefaultRegistry().get("act")!;
    const reply = await tool.handler({ url: `${fixture.url}/sign-in.html`, steps: STEPS });
    expect(leaks(JSON.stringify(reply))).toEqual([]);
    const { file } = (JSON.parse(textOf(reply.content[0])) as { diagnostics: { file: string } }).diagnostics;
    const written = fs.readFileSync(file, "utf8");
    expect(written).toContain("PHPSESSID");
    expect(leaks(written)).toEqual([]);
  }, 60_000);
});
