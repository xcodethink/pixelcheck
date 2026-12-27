/**
 * `run_tests` over a real MCP connection, with the real Playwright runner and
 * real Chromium. Starts dist/mcp/server.js in a sample project, so
 * `npm run build` has to come first.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { processesUnder, running } from "../helpers/processes.js";
import { writeFile } from "../test-runner/fake-project.js";

const SERVER = path.resolve("dist/mcp/server.js");
const PASSWORD = "Correct-Horse/9 battery";

let work: string;
let dir: string;
let client: Client;
let transport: StdioClientTransport;
/** Every process of a run, listed while its tests are open. */
let started: number[];

beforeEach(async () => {
  if (!fs.existsSync(SERVER)) throw new Error(`Missing ${SERVER}. Run \`npm run build\` first.`);
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-")));
  dir = path.join(work, "project");
  started = [];
  writeFile(dir, "package.json", "{}");
  writeFile(dir, ".env", `SHOP_PASSWORD="${PASSWORD}"\n`);
  transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    cwd: dir,
    env: { ...(process.env as Record<string, string>), PIXELCHECK_HOME: path.join(work, "home"), ANTHROPIC_API_KEY: "sk-ant-not-a-real-key" },
    stderr: "ignore",
  });
  client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(transport);
});
afterEach(async () => {
  await client.close();
  if (started.length > 0) for (const pid of running(started)) process.kill(pid, "SIGKILL");
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const call = (args: Record<string, unknown>, signal?: AbortSignal) =>
  client.callTool({ name: "run_tests", arguments: args }, undefined, { timeout: 80_000, signal });

describe("run_tests", () => {
  it("replies with a real failure, without the password the page showed and without PixelCheck's key", async () => {
    writeFile(
      dir,
      "tests/e2e/login.spec.ts",
      `import { test, expect } from "@playwright/test";
test("signs in", async ({ page }) => {
  expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  await page.setContent('<label>Password <input></label><p role="status"></p>');
  await page.getByLabel("Password").fill(process.env.SHOP_PASSWORD!);
  await page.evaluate(() => (document.querySelector("p")!.textContent = "Wrong password: " + document.querySelector("input")!.value));
  console.log("this goes to the log, not to the client");
  await expect(page.getByRole("status")).toHaveText("Welcome", { timeout: 300 });
});
test("opens", async ({ page }) => { await page.setContent("<h1>Shop</h1>"); await expect(page.getByRole("heading")).toHaveText("Shop"); });`,
    );
    const reply = (await call({})) as { isError?: boolean; content: Array<{ text: string }> };
    const text = reply.content.map((c) => c.text).join("\n");
    const json = JSON.parse(reply.content[0]!.text);
    expect(reply.isError ?? false).toBe(false);
    expect(json).toMatchObject({ status: "failed", passed: 1, failed: 1, assertions: 3, playwright: { from: "pixelcheck" } });
    expect(json.failures[0]).toMatchObject({ file: "tests/e2e/login.spec.ts", line: 8, title: "signs in", diff: null });
    expect(json.failures[0].error).toContain("Wrong password: [REDACTED]");
    for (const form of [PASSWORD, encodeURIComponent(PASSWORD), Buffer.from(PASSWORD).toString("base64")]) expect(text).not.toContain(form);
    expect(text.length).toBeLessThanOrEqual(6_000);
    for (const file of [json.failures[0].trace, json.failures[0].screenshot]) {
      expect(fs.statSync(path.join(dir, json.artifacts_dir, file)).size, file).toBeGreaterThan(0);
    }
    expect(fs.statSync(path.join(dir, json.report)).size).toBeGreaterThan(0);
  });
});

describe.skipIf(process.platform === "win32")("a run that is not wanted any more", () => {
  /** Start two endless tests, each with a browser, and list what runs under the server. */
  async function startEndless(signal?: AbortSignal): Promise<void> {
    writeFile(
      dir,
      "tests/e2e/endless.spec.ts",
      `import { test } from "@playwright/test";
import * as fs from "node:fs";
test.describe.configure({ mode: "parallel" });
for (const name of ["one", "two"]) test(name, async ({ page }) => {
  test.setTimeout(0);
  await page.setContent("<h1>Shop</h1>");
  fs.writeFileSync(name + ".opened", "");
  await new Promise(() => {});
});`,
    );
    call({ workers: 2 }, signal).catch(() => {});
    await vi.waitFor(() => expect(["one", "two"].every((name) => fs.existsSync(path.join(dir, `${name}.opened`)))).toBe(true), {
      timeout: 40_000, interval: 100,
    });
    started = processesUnder(transport.pid!).filter((pid) => pid !== transport.pid);
    // The runner, two workers and two browsers of several processes.
    expect(started.length).toBeGreaterThan(6);
  }

  it("runs the test again that a failure's file and line name, wherever the test failed", async () => {
    const SHOP = `import { test, expect } from "@playwright/test";
import { opened } from "./opened";
test("opens", async ({ page }) => {
  await opened(page);
});
test.describe("checkout", () => {
  test.beforeEach(async () => {
    expect(process.env.HOOK).toBeUndefined();
  });
  test("shows the total", async ({ page }) => {
    await page.setContent("<h1>Shop</h1>");
    await expect(page.getByRole("heading")).toHaveText("Total", { timeout: 300 });
  });
});`;
    writeFile(dir, "tests/e2e/shop.spec.ts", SHOP);
    writeFile(dir, "tests/e2e/opened.ts", `import { expect } from "@playwright/test";
export const opened = async (page) => {
  await expect(page.getByRole("heading")).toHaveText("Shop", { timeout: 300 });
};`);
    const run = async (args: Record<string, unknown>) => {
      const reply = (await call(args)) as { isError?: boolean; content: Array<{ text: string }> };
      return JSON.parse(reply.content[0]!.text);
    };
    const all = await run({});
    expect(all).toMatchObject({ failed: 2 });
    for (const { file, line, title } of all.failures) {
      const again = await run({ files: [`${file}:${line}`] });
      expect(again.failures.map((f: { title: string }) => f.title), `${file}:${line}`).toEqual([title]);
    }
    const [helper] = all.failures.filter((f: { title: string }) => f.title === "opens");
    expect(helper).toMatchObject({ line: 3, error: expect.stringContaining("tests/e2e/opened.ts:3") });
    // As Playwright prints it, with the column.
    expect(await run({ files: ["tests/e2e/shop.spec.ts:12:5"] })).toMatchObject({ failed: 1, failures: [{ title: "checkout › shows the total" }] });

    writeFile(dir, ".env", "HOOK=1\n");
    const inHook = await run({ files: ["tests/e2e/shop.spec.ts:12"] });
    expect(inHook.failures).toMatchObject([{ line: 10, error: expect.stringContaining("tests/e2e/shop.spec.ts:8") }]);

    const none = await run({ files: ["tests/e2e/shop.spec.ts:8", "tests/e2e/shop.spec.ts:3"] });
    expect(none).toMatchObject({ status: "no_tests", passed: 0, failed: 0 });
    expect(none.error).toMatch(/^No test is on line 8 of tests\/e2e\/shop\.spec\.ts\. .*line 3 \("opens"\) and line 10 \("checkout › shows the total"\)/);
  }, 90_000);

  it("leaves no process three seconds after the client cancels it", async () => {
    const cancel = new AbortController();
    await startEndless(cancel.signal);
    cancel.abort();
    await vi.waitFor(() => expect(running(started)).toEqual([]), { timeout: 3_000, interval: 50 });
    // The server is still there, and the project is free for the next run.
    const next = (await call({ grep: "none" })) as { content: Array<{ text: string }> };
    expect(next.content[0]!.text).toContain(`"status":"no_tests"`);
  });

  it.each(["SIGTERM", "SIGKILL"] as const)("ends when its server is stopped with %s", async (signal) => {
    await startEndless();
    process.kill(transport.pid!, signal);
    await vi.waitFor(() => expect(running(started)).toEqual([]), { timeout: 10_000, interval: 200 });
  });
});
