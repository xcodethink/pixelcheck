/** The settings of a scenario's checks, on a real page. */
import * as http from "node:http";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { StepSchema } from "../../src/core/types.js";
import { executeStep, type StepContext } from "../../src/handlers/index.js";

const PAGE = `<!doctype html><html lang="en"><title>Shop</title>
<main><h1>Tea</h1><p>Hello Kim</p></main>
<div class="widget"><img src="data:,"></div>
<script>setTimeout(() => document.querySelector("main").insertAdjacentHTML("beforeend", '<p id="total">Total: 9 USD</p>'), 700)</script></html>`;

let server: http.Server;
let browser: Browser;
let page: Page;

beforeAll(async () => {
  server = http.createServer((_req, res) => void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  browser = await chromium.launch({ headless: true });
});
afterAll(async () => {
  await browser?.close();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});
beforeEach(async () => {
  await page?.close();
  page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
});

const run = (step: Record<string, unknown>) => {
  const ctx = {
    page, stagehand: {}, persona: { id: "p", display_name: "Kim", test_credentials: { password: "Kim's \"9\" & more" } }, scenario: { id: "s", steps: [] },
    recorder: { screenshot: async () => ({ filepath: "x.png", sha256: "x" }), drainConsoleErrors: () => [] },
    store: {}, criticResults: [], cost: { value: 0 }, stripeSecrets: {}, diffResults: [],
  } as unknown as StepContext;
  return executeStep(StepSchema.parse({ id: "check", retry: 0, ...step }), ctx);
};

describe("assert_a11y", () => {
  const violations = async (exclude?: string[]) => ((await run({ type: "assert_a11y", exclude })).output as { violations: Array<{ id: string }> }).violations.map((v) => v.id);

  it("leaves out what `exclude` names, and nothing else", async () => {
    expect(await violations()).toEqual(["image-alt"]);
    expect(await violations([".cookie-banner"])).toEqual(["image-alt"]);
    expect(await violations([".cookie-banner", ".widget"])).toEqual([]);
  });

  it("does not pass when `exclude` cannot be read", async () => {
    const result = await run({ type: "assert_a11y", exclude: ["div["] });
    expect(result.status).toBe("warn");
    expect(JSON.stringify(result.output)).toContain("div[");
  });
});

describe("templates", () => {
  it("are filled in what a step looks for", async () => {
    for (const step of [
      { type: "wait_for", text: "Hello ${persona.display_name}" },
      { type: "wait_for", selector: "p:text-is('Hello ${persona.display_name}')" },
      { type: "assert_dom", selector: "p", expected: { text_contains: "Hello ${persona.display_name}" } },
    ]) expect(await run(step)).toMatchObject({ status: "pass" });
  });

  it("leave no password in the error, however the browser writes it", async () => {
    const text = "${persona.test_credentials.password}";
    for (const step of [
      { type: "wait_for", text, timeout: 200 },
      { type: "wait_for", selector: `text=${text}`, timeout: 200 },
      { type: "assert_dom", selector: "h1", expected: { text_contains: text } },
    ]) {
      const { error } = await run(step);
      expect(error).toContain("%persona.test_credentials.password%");
      expect(error).not.toMatch(/Kim|more/);
    }
  });
});

describe("assert_dom", () => {
  const total = { type: "assert_dom", selector: "#total", expected: { text_contains: "9 USD", visible: true } };

  it("waits as long as `timeout` for something the page shows later", async () => {
    expect(await run({ ...total, timeout: 10_000 })).toMatchObject({ status: "pass" });
  });

  it("then fails, and says what was there and how long it waited", async () => {
    const result = await run({ ...total, expected: { text_contains: "10 USD" }, timeout: 1_500 });
    expect(result.error).toBe('assert_dom failed: expected text to contain "10 USD", got "Total: 9 USD" (waited 1500 ms)');
    expect(result.duration_ms).toBeGreaterThanOrEqual(1_500);
  });
});
