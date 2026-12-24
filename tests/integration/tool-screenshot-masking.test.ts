/**
 * `see` and `act` mask sensitive fields in their screenshots, as audits do.
 *
 * They took their screenshots straight from the page, so a token typed or
 * prefilled in a field was in the saved image and in the image sent to the
 * model, while the page summary of the same call showed it as redacted.
 *
 * The page here reports, at the moment PixelCheck marks a field for
 * masking, the values its fields hold, and again once the mark is gone, by
 * requesting /seen on the test server. Masking marks each field it masks
 * and removes the mark when it puts the value back. `auth_code` is masked
 * in the page summary; screenshots now use the same list of names.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { screenshotMasked } from "../../src/core/masked-screenshot.js";

const PAGE = `<!doctype html><title>Sign in</title>
<form>
  <input name="session_token" id="tok" value="tok-abc123-SECRET">
  <input type="password" id="pw" value="hunter2-REAL">
  <input name="api-key" id="key" value="key-9f8e7d">
  <input name="auth_code" id="code" value="code-55aa">
  <input name="username" id="user" value="alice@example.test">
</form>
<script>
  const report = (when) => {
    const vals = ["tok", "pw", "key", "code", "user"].map((id) => document.getElementById(id).value);
    new Image().src = "/seen?when=" + when + "&v=" + encodeURIComponent(JSON.stringify(vals));
  };
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.attributeName !== "data-pixelcheck-redacted") continue;
      report(r.target.hasAttribute("data-pixelcheck-redacted") ? "masked" : "restored");
      return;
    }
  }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ["data-pixelcheck-redacted"] });
</script>`;

const ORIGINAL = ["tok-abc123-SECRET", "hunter2-REAL", "key-9f8e7d", "code-55aa", "alice@example.test"];
const MASKED = ["********", "********", "********", "********", "alice@example.test"];

let server: http.Server;
let base: string;
let workspace: string;
let seen: Array<{ when: string; values: string[] }> = [];

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tool-screenshot-masking-"));
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/seen") {
      seen.push({ when: u.searchParams.get("when") ?? "", values: JSON.parse(u.searchParams.get("v") ?? "[]") });
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
});

/** Wait until the page's reports have reached the server. */
async function reports(n: number): Promise<Array<{ when: string; values: string[] }>> {
  const until = Date.now() + 5_000;
  while (seen.length < n && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  return seen;
}

describe("screenshots of the one-call tools mask sensitive fields", () => {
  it("see: the fields are masked while the screenshot is taken", async () => {
    const r = await see({ url: `${base}/form`, artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    const got = await reports(1);
    expect(got[0]).toEqual({ when: "masked", values: MASKED });
  }, 30_000);

  it("act: a screenshot step masks them and puts them back for the steps after it", async () => {
    const r = await act({
      url: `${base}/form`,
      steps: [{ type: "screenshot" }, { type: "fill", selector: "#user", value: "bob@example.test" }],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(r.status).toBe("ok");
    const got = await reports(2);
    expect(got[0]).toEqual({ when: "masked", values: MASKED });
    expect(got[1]).toEqual({ when: "restored", values: ORIGINAL });
  }, 30_000);
});

describe("screenshotMasked", () => {
  let browser: Browser;

  beforeAll(async () => {
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
  });

  it("masks the fields for the screenshot only", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${base}/form`);
      const shot = page.screenshot.bind(page);
      let during: string[] = [];
      page.screenshot = (async (o?: Parameters<typeof shot>[0]) => {
        during = await page.$$eval("input", (els) => els.map((e) => (e as HTMLInputElement).value));
        return shot(o);
      }) as typeof page.screenshot;
      const buf = await screenshotMasked(page, { type: "png" });
      expect(buf.length).toBeGreaterThan(0);
      expect(during).toEqual(MASKED);
      expect(await page.$$eval("input", (els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(ORIGINAL);
    } finally {
      await page.close();
    }
  }, 30_000);
});
