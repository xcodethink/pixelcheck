/**
 * A page that does not answer ends the call instead of holding it forever.
 *
 * Real Chromium. While a page runs a script of its own that never returns,
 * or navigates to an address that never answers, Playwright waits forever
 * for any script sent to it: the settle step and the reads after it used
 * to hang until the client gave up.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

import { settleAfterLoad, trackRequests } from "../../src/core/page-settle.js";
import { act } from "../../src/core/primitives/act.js";
import { see } from "../../src/core/primitives/see.js";
import { WhiteboxCollector } from "../../src/core/whitebox-collector.js";

let server: http.Server;
let base: string;
let workspace: string;
let browser: Browser | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const html = (body: string) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(body);
    };
    // Once loaded, a script that never returns keeps the page busy.
    if (req.url === "/busy") return html("<h1>Busy</h1><script>addEventListener('load', () => setTimeout(() => { for (;;) {} }, 50))</script>");
    if (req.url === "/busy-form") return html("<input id='name'><script>addEventListener('load', () => setTimeout(() => { for (;;) {} }, 50))</script>");
    // Once loaded, the page navigates to an address that never answers.
    if (req.url === "/moves-on") return html("<h1>Moving on</h1><script>addEventListener('load', () => setTimeout(() => { location.href = '/never' }, 50))</script>");
    if (req.url === "/never") return;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "page-not-answering-"));
}, 60_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("a page that does not answer", () => {
  it("see: a busy page ends the call with the reason, not a hang", async () => {
    const started = Date.now();
    const r = await see({ url: `${base}/busy`, artifactsRoot: workspace, timeoutMs: 15_000, cache: false });
    expect(Date.now() - started).toBeLessThan(40_000);
    expect(r.status).toBe("error");
    expect(r.error).toMatch(/^The page did not answer within 10 s while reading its title: it is busy running a script/);
    expect(r.may_still_be_loading).toBe(true);
  }, 60_000);

  it("the settle step ends on a page navigating to an address that never answers", async () => {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`${base}/moves-on`, { waitUntil: "load" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    const settled = await settleAfterLoad(page, trackRequests(page));
    // Its 3 s budget, plus a second for each script the page did not answer.
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(settled).toBe(false);
  }, 60_000);

  it("act: a fill and a key press on a busy page each end with the reason, and so does the call", async () => {
    const started = Date.now();
    const r = await act({
      url: `${base}/busy-form`,
      steps: [
        { type: "fill", selector: "#name", value: "Ada", timeout_ms: 2_000 },
        { type: "press", key: "Enter" },
      ],
      stopOnError: false,
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(Date.now() - started).toBeLessThan(60_000);
    expect(r.status).toBe("error");
    expect(r.steps.map((s) => s.status)).toEqual(["error", "error"]);
    // The key was sent, so the step says not to repeat it blindly, and then why it was not confirmed.
    expect(r.steps[1]!.error_code).toBe("timeout_maybe_applied");
    expect(r.steps[1]!.error).toMatch(/^The key press did not finish within 10000 ms, and it may have taken effect\. Look at the page before you repeat it/);
    expect(r.steps[1]!.error).toMatch(/The page did not answer within 10 s while pressing a key/);
    expect(r.steps[1]!.error).not.toContain("Retry");
    // The reads after it fail too. That the key may have taken effect matters more than which read failed first.
    expect(r.error_code).toBe("timeout_maybe_applied");
    expect(r.error).toMatch(/^step 1 \(press\): The key press did not finish within 10000 ms, and it may have taken effect/);
  }, 90_000);

  it("diagnostics of a page and a popup that do not answer end with what could be read", async () => {
    browser ??= await chromium.launch({ headless: true });
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const whitebox = new WhiteboxCollector(context, page);
      whitebox.attach();
      await page.goto(`${base}/busy`, { waitUntil: "load" });
      const popup = await context.newPage();
      await popup.goto(`${base}/busy`, { waitUntil: "load" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const started = Date.now();
      const data = await whitebox.collect();
      // One read limit for the popup's title (its text is not asked for)
      // and one for the page's storage, side by side.
      expect(Date.now() - started).toBeLessThan(25_000);
      expect(data.storage).toMatchObject({ local_storage: {}, session_storage: {} });
      expect(data.popups).toHaveLength(1);
      expect(data.popups[0]).toMatchObject({ title: "", body_text: "", closed: false });
    } finally {
      await context.close().catch(() => {});
    }
  }, 60_000);
});
