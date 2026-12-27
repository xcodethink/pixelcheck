/**
 * `pixelcheck test --browser` with the real Playwright runner and the real
 * Chromium, Firefox and WebKit. The saved test comes from the MCP server and
 * one test starts dist/cli.js, so `npm run build` has to come first.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { BROWSER_NAMES } from "../../src/core/browser/browser-name.js";
import { CallCancelledError } from "../../src/core/call-scope.js";
import { runTests, type RunTestsOptions } from "../../src/core/test-runner/run.js";
import { processesUnder, running } from "../helpers/processes.js";
import { startRealServer } from "../helpers/real-server.js";
import { writeFile } from "../test-runner/fake-project.js";

const CLI = path.resolve("dist/cli.js");

let site: http.Server;
let origin: string;
/** Set to give the last page a wrong heading. */
let broken = false;
let work: string;
let dir: string;

const page = (title: string, body = ""): string => `<!doctype html><html lang="en"><title>${title}</title><h1>${title}</h1>${body}</html>`;

/** Written as a person would, against the same shop. */
const cart = (): string => `import { test, expect } from "@playwright/test";
test("a cart keeps what was put in it", async ({ page, browserName }) => {
  await page.goto("${origin}/shop");
  await page.getByRole("button", { name: "Add" }).click();
  await expect(page.getByRole("status")).toHaveText("1 in the cart");
  await page.getByRole("link", { name: "Checkout" }).click();
  await expect(page.getByRole("heading")).toHaveText("Checkout");
  test.info().annotations.push({ type: "ran in", description: browserName });
});`;

beforeAll(async () => {
  site = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/shop") {
      const add = `document.querySelector("output").textContent = "1 in the cart"`;
      return void res.end(page("Shop", `<button onclick='${add}'>Add</button><output></output><a href="/checkout">Checkout</a>`));
    }
    if (req.url === "/checkout") return void res.end(page(broken ? "Something went wrong" : "Checkout"));
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});
afterAll(async () => {
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
});

beforeEach(() => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-browsers-")));
  dir = path.join(work, "project");
  writeFile(dir, "package.json", "{}");
  vi.stubEnv("PIXELCHECK_HOME", path.join(work, "home"));
  broken = false;
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const run = (opts: Partial<RunTestsOptions> = {}) => runTests({ projectDir: dir, output: "file", ...opts });

/** The browser each test ran in, by its own word. */
function ranIn(results: string): string[] {
  const text = fs.readFileSync(path.join(dir, results), "utf8");
  return [...text.matchAll(/"type": "ran in",\s*"description": "(\w+)"/g)].map((m) => m[1]!);
}

/** The command line, while this process goes on serving the shop. */
function cli(...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, "test", ...args], { cwd: dir, env: process.env }, (err, stdout, stderr) =>
      resolve({ status: err ? Number(err.code) : 0, stdout, stderr }),
    );
  });
}

describe("a project's tests", () => {
  it("pass in all three browsers, one that act saved and one written by hand, and fail in all three when the page breaks", async () => {
    writeFile(dir, "tests/e2e/cart.spec.ts", cart());
    const server = await startRealServer(path.join(work, "home"), {}, dir);
    try {
      const reply = await server.call("act", {
        url: `${origin}/shop`,
        steps: [
          { type: "click", selector: "button" },
          { type: "wait_for", selector: "text=1 in the cart" },
          { type: "click", selector: "a" },
        ],
        save_test: { file: "tests/e2e/saved.spec.ts", name: "checkout opens" },
      });
      expect(reply.json.saved_test).toMatchObject({ saved: true });
    } finally {
      await server.close();
    }

    for (const browser of BROWSER_NAMES) {
      const passed = await run({ browser });
      expect(passed, `${browser}: ${JSON.stringify(passed.failures)}`).toMatchObject({ status: "passed", passed: 2, failed: 0 });
      expect(passed.browser, browser).toBe(browser === "chromium" ? undefined : browser);
      expect(new Set(ranIn(passed.results!)), browser).toEqual(new Set([browser]));
    }

    broken = true;
    for (const browser of BROWSER_NAMES) {
      const failed = await run({ browser });
      expect(failed, browser).toMatchObject({ status: "failed", passed: 0, failed: 2 });
      expect(failed.failures.map((f) => f.file).sort()).toEqual(["tests/e2e/cart.spec.ts", "tests/e2e/saved.spec.ts"]);
      for (const failure of failed.failures) {
        expect(failure.error, browser).toMatch(/Checkout/);
        expect(fs.statSync(path.join(dir, failure.trace!)).size, browser).toBeGreaterThan(1_000);
        expect(fs.statSync(path.join(dir, failure.screenshot!)).size, browser).toBeGreaterThan(1_000);
      }
    }
  });

  it("keep the settings of a configuration that names its browsers, whose projects the option chooses among", async () => {
    writeFile(dir, "tests/size.spec.ts", `import { test, expect } from "@playwright/test";
test("size", async ({ page, browserName }) => {
  expect([browserName, page.viewportSize()!.width]).toEqual([test.info().project.name === "small" ? "firefox" : "chromium", test.info().project.name === "small" ? 400 : 1280]);
});`);
    writeFile(dir, "playwright.config.ts", `import { defineConfig, devices } from "@playwright/test";
export default defineConfig({ testDir: "tests", projects: [
  { name: "desk", use: { ...devices["Desktop Chrome"] } },
  { name: "small", use: { ...devices["Desktop Firefox"], viewport: { width: 400, height: 700 } } },
] });`);
    const firefox = await cli("--browser", "firefox");
    expect([firefox.status, firefox.stdout], firefox.stderr).toEqual([0, expect.stringContaining("1 passed, 0 failed, 0 flaky, 0 skipped in Firefox (")]);
    expect((await cli()).stdout).toContain("2 passed, 0 failed");

    const runs = fs.readdirSync(path.join(dir, "reports/tests")).length;
    const webkit = await cli("--browser", "webkit");
    expect(webkit.status).toBe(2);
    expect(webkit.stderr).toContain("none of its projects uses WebKit: desk (Chromium), small (Firefox)");
    expect(fs.readdirSync(path.join(dir, "reports/tests"))).toHaveLength(runs);
  });

  it("run in the browser that is named when the configuration names one without projects", async () => {
    writeFile(dir, "tests/e2e/cart.spec.ts", cart());
    writeFile(dir, "playwright.config.ts", `export default { testDir: "tests", use: { browserName: "firefox" } };`);
    const webkit = await cli("--browser", "webkit");
    expect(webkit.status, webkit.stdout + webkit.stderr).toBe(0);
    const [last] = fs.readdirSync(path.join(dir, "reports/tests")).filter((name) => !name.startsWith("."));
    expect(new Set(ranIn(`reports/tests/${last}/results.json`))).toEqual(new Set(["webkit"]));
  });
});

// Windows has no `ps`, and ends a tree by its root.
describe.skipIf(process.platform === "win32").each(BROWSER_NAMES)("a run in %s that is stopped", (browser) => {
  let started: number[] = [];
  afterEach(() => {
    // Only a failing test leaves something here; it must not stay on the machine.
    if (started.length > 0) for (const pid of running(started)) process.kill(pid, "SIGKILL");
    started = [];
  });

  it("leaves no process and no folder", async () => {
    const temp = path.join(work, "temp");
    fs.mkdirSync(temp);
    vi.stubEnv("TMPDIR", temp);
    writeFile(dir, "tests/endless.spec.ts", `import { test } from "@playwright/test";
import * as fs from "node:fs";
test.describe.configure({ mode: "parallel" });
test.setTimeout(0);
for (const name of ["one", "two"]) test(name, async ({ page }) => {
  await page.goto("${origin}/shop");
  fs.writeFileSync(name + ".opened", "");
  await page.evaluate(() => { for (;;); });
});`);
    const cancel = new AbortController();
    const result = run({ browser, workers: 2, signal: cancel.signal });
    result.catch(() => {});
    await vi.waitFor(() => expect(["one", "two"].every((name) => fs.existsSync(path.join(dir, `${name}.opened`)))).toBe(true), {
      timeout: 60_000, interval: 100,
    });
    started = processesUnder(process.pid).filter((pid) => pid !== process.pid);
    expect(started.length).toBeGreaterThan(5);
    expect(fs.readdirSync(temp).filter((name) => name.startsWith("pixelcheck-home-"))).toHaveLength(1);
    cancel.abort();
    await expect(result).rejects.toBeInstanceOf(CallCancelledError);
    await vi.waitFor(() => expect(running(started)).toEqual([]), { timeout: 5_000, interval: 100 });
    // Playwright keeps the compiled tests there, for all runs.
    const left = fs.readdirSync(temp).filter((name) => /^(pixelcheck|playwright)/.test(name) && !name.startsWith("playwright-transform-cache"));
    expect(left).toEqual([]);
  });
});
