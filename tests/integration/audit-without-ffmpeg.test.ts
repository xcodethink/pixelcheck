/**
 * An audit on a machine that has the headless shell but not Playwright's
 * ffmpeg: the state a fresh install used to leave, since the install script
 * fetched only the browser.
 *
 * Audits record video, and opening a page in a context that records video
 * needs ffmpeg, so the audit used to die on its first page with
 * "Executable doesn't exist at .../ffmpeg-<rev>/ffmpeg-...". Now it records
 * without video, carries a warning, and gets as far as the next real
 * problem: here, that a model is asked to judge and no API key is set (so
 * nothing is spent).
 *
 * The real `pixelcheck-mcp` (dist/, so `npm run build` first) runs with
 * PLAYWRIGHT_BROWSERS_PATH pointing at a directory that links only the
 * installed headless-shell builds. Playwright reads that variable when it
 * loads, which is why this goes through a child process.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { browsersRoot, NO_VIDEO_WARNING } from "../../src/core/browser-install.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");

let workspace: string;
let browsers: string;
let fixture: FixtureServer;

beforeAll(async () => {
  if (!fs.existsSync(SERVER_ENTRY)) {
    throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  }
  // The reply quotes paths under this folder, and the test checks that it
  // never names an `ffmpeg-<rev>` folder. A name like "audit-without-ffmpeg-"
  // plus a random suffix that starts with a digit matched that check.
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "audit-no-video-"));
  browsers = path.join(workspace, "browsers");
  fs.mkdirSync(browsers);
  const real = browsersRoot();
  const shells = fs.readdirSync(real).filter((d) => d.startsWith("chromium_headless_shell-"));
  if (shells.length === 0) throw new Error(`no headless-shell build under ${real}; run \`npx playwright install chromium\``);
  for (const d of shells) {
    fs.symlinkSync(path.join(real, d), path.join(browsers, d), process.platform === "win32" ? "junction" : "dir");
  }
  fixture = await startFixtureServer();
}, 60_000);

afterAll(async () => {
  await fixture?.close().catch(() => {});
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("audit_url without ffmpeg", () => {
  it("runs without video, says so, and stops at the missing key", async () => {
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      PLAYWRIGHT_BROWSERS_PATH: browsers,
      PIXELCHECK_HOME: path.join(workspace, "home"),
      PIXELCHECK_ALLOW_PRIVATE: "1",
      PIXELCHECK_SKIP_BROWSER_DOWNLOAD: "1",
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
    const client = new Client({ name: "audit-without-ffmpeg", version: "1.0.0" });
    await client.connect(transport);
    try {
      type Reply = { isError?: boolean; content: Array<{ type: string; text: string }> };
      const url = `${fixture.url}/index.html`;
      // Without a key the calling AI does the judging, and nothing stops it.
      const byCaller = (await client.callTool({ name: "audit_url", arguments: { url } })) as Reply;
      const brief = byCaller.content.map((c) => c.text).join("\n");
      expect(byCaller.isError, brief).toBeFalsy();
      expect(brief).not.toMatch(/Executable doesn't exist/);

      const res = (await client.callTool({ name: "audit_url", arguments: { url, judge_by: "model" } })) as Reply;
      const text = res.content.map((c) => c.text).join("\n");

      expect(text).not.toMatch(/Executable doesn't exist/);
      expect(text).not.toMatch(/ffmpeg-\d+/);
      expect(res.isError).toBe(true);
      expect(text).toMatch(/ANTHROPIC_API_KEY/);
      expect(text).toContain(NO_VIDEO_WARNING);

      const html = fs.readFileSync((JSON.parse(res.content[0]!.text) as { report_html: string }).report_html, "utf8");
      expect(html).toContain("ffmpeg is missing");
      expect(fs.readdirSync(browsers).some((d) => d.startsWith("ffmpeg-"))).toBe(false);
    } finally {
      await client.close().catch(() => {});
    }
  }, 180_000);
});
