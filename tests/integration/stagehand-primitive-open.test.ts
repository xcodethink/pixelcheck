/**
 * The real Stagehand open path of the `act` and `extract` primitives, against
 * a real Chromium and a page served from 127.0.0.1. No model is called: the
 * API key is fake, `extract` swaps only the model call through its
 * `_callExtract` seam, and `act` runs a plain click step on the Stagehand
 * engine.
 *
 * Why this exists: the unit tests replace the whole open path with a fake, so
 * they stayed green while every real call failed with
 * "this.context.on is not a function" (Stagehand's V3Context is not a
 * Playwright BrowserContext). These tests run the default open path itself.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, expect, beforeAll, afterAll } from "vitest";

import { act } from "../../src/core/primitives/act.js";
import { extract } from "../../src/core/primitives/extract.js";
import {
  launchChromiumWithCdp,
  attachStagehandToCdp,
  type StagehandCtor,
} from "../../src/core/stagehand-wrapper.js";

const PAGE = `<!doctype html>
<html><head><title>Open path fixture</title></head>
<body>
  <h1>Open path fixture</h1>
  <button id="go" onclick="document.getElementById('out').textContent='clicked'">Go</button>
  <p id="out">idle</p>
</body></html>`;

let server: http.Server;
let baseUrl: string;
let artifactsRoot: string;
const savedKey = process.env.ANTHROPIC_API_KEY;

beforeAll(async () => {
  // A fake key: if anything below reached the model it would fail loudly,
  // and nothing here is meant to.
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-not-a-real-key";
  artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-open-path-"));
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr !== "object") throw new Error("no server address");
  baseUrl = `http://127.0.0.1:${addr.port}/`;
});

afterAll(async () => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(artifactsRoot, { recursive: true, force: true });
});

describe("Stagehand open path (real browser, no model call)", () => {
  it("extract: opens the page and returns the extracted data", async () => {
    const result = await extract({
      url: baseUrl,
      instruction: "read the heading",
      headless: true,
      waitFor: "load",
      artifactsRoot,
      cache: false,
      _callExtract: async () => ({ heading: "Open path fixture" }),
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe("ok");
    expect(result.data).toEqual({ heading: "Open path fixture" });
    expect(result.title).toBe("Open path fixture");
  }, 90_000);

  it("act: runs a step on the Stagehand engine", async () => {
    const result = await act({
      url: baseUrl,
      engine: "stagehand",
      steps: [
        { type: "click", selector: "#go" },
        { type: "wait_for", selector: "#out:has-text('clicked')" },
      ],
      headless: true,
      waitFor: "load",
      artifactsRoot,
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe("ok");
    expect(result.steps.map((s) => s.status)).toEqual(["ok", "ok"]);
  }, 90_000);

  it("Stagehand attaches to the page Playwright opened", async () => {
    const mod = (await import("@browserbasehq/stagehand")) as unknown as {
      Stagehand: StagehandCtor;
    };
    const { browser, cdpWsUrl } = await launchChromiumWithCdp({ headless: true });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.goto(baseUrl, { waitUntil: "load" });

      const stagehand = await attachStagehandToCdp(mod.Stagehand, cdpWsUrl, {
        apiKey: process.env.ANTHROPIC_API_KEY,
      });
      try {
        // The page Stagehand's act/extract will drive is the one we opened.
        const urls = stagehand.context.pages().map((p) => p.url());
        expect(urls).toContain(baseUrl);
      } finally {
        await stagehand.close({ force: true }).catch(() => undefined);
      }
    } finally {
      await browser.close().catch(() => undefined);
    }
  }, 90_000);
});
