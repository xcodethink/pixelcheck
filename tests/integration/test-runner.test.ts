/**
 * `pixelcheck test` with the real Playwright runner and real Chromium.
 *
 * The sample projects are made in the system's temporary folder, where no
 * folder above them holds a Playwright. One test starts dist/cli.js, so
 * `npm run build` has to come first.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CallCancelledError } from "../../src/core/call-scope.js";
import { runTests, type RunTestsOptions } from "../../src/core/test-runner/run.js";
import { writeFile } from "../test-runner/fake-project.js";

const BUNDLED = path.resolve("node_modules/playwright");
const BUNDLED_VERSION = (JSON.parse(fs.readFileSync(path.join(BUNDLED, "package.json"), "utf8")) as { version: string }).version;
const CLI = path.resolve("dist/cli.js");

let work: string;
let dir: string;

beforeEach(() => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "run-tests-")));
  dir = path.join(work, "project");
  fs.mkdirSync(dir);
  vi.stubEnv("PIXELCHECK_HOME", path.join(work, "home"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

function files(contents: Record<string, string>): void {
  for (const [file, text] of Object.entries(contents)) writeFile(dir, file, text);
}

/** Give the project a Playwright of its own that is this repository's copy. */
function linkPlaywright(): void {
  fs.mkdirSync(path.join(dir, "node_modules", "@playwright"), { recursive: true });
  for (const name of ["playwright", "playwright-core", "@playwright/test"]) {
    fs.symlinkSync(path.resolve("node_modules", name), path.join(dir, "node_modules", name), "junction");
  }
}

const run = (opts: Partial<RunTestsOptions> = {}) => runTests({ projectDir: dir, output: "file", ...opts });

/** The pids of every process under `root`, itself included. */
function processesUnder(root: number): number[] {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  const under = new Set([root]);
  for (let before = 0; before !== under.size; ) {
    before = under.size;
    for (const [pid, parent] of rows) if (under.has(parent)) under.add(pid);
  }
  return [...under];
}

/** Those of `pids` that still run; one that has ended and waits to be collected does not count. */
function running(pids: number[]): number[] {
  const { stdout } = spawnSync("ps", ["-o", "pid=,stat=", "-p", pids.join(",")], { encoding: "utf8" });
  return stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, state]) => pid && !state!.startsWith("Z"))
    .map(([pid]) => Number(pid));
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("the results", () => {
  const PAGE = (colour: string) => `<body style="margin:0;background:${colour}"><h1>Shop</h1></body>`;
  const SAMPLE = {
    "package.json": "{}",
    "playwright.config.ts": `import { defineConfig } from "@playwright/test";
export default defineConfig({ testDir: "tests", retries: 1, use: { trace: "retain-on-failure", screenshot: "only-on-failure" } });`,
    "tests/shop.spec.ts": `import { test, expect } from "@playwright/test";
import * as fs from "node:fs";
test("shows the heading", async ({ page }) => {
  await page.setContent(fs.readFileSync("page.html", "utf8"));
  await expect(page.getByRole("heading")).toHaveText("Shop");
});
test("opens the second time", async () => {
  expect(test.info().retry).toBe(1);
});
test.skip("is left out", async () => {});
test.describe("checkout", () => {
  test("shows the total", async ({ page }) => {
    await page.setContent(fs.readFileSync("page.html", "utf8"));
    await expect(page.getByRole("heading")).toHaveText("Total: 12", { timeout: 300 });
  });
});`,
    "tests/look.spec.ts": `import { test, expect } from "@playwright/test";
import * as fs from "node:fs";
test("looks the same", async ({ page }) => {
  await page.setContent(fs.readFileSync("page.html", "utf8"));
  await expect(page).toHaveScreenshot("shop.png");
});`,
    "page.html": PAGE("white"),
  };

  it("agree with Playwright's own, for passed, failed, flaky and skipped tests and a changed baseline image", async () => {
    files(SAMPLE);
    linkPlaywright();

    const first = await run({ files: ["tests/look.spec.ts"], retries: 0 });
    expect(first).toMatchObject({ status: "failed", passed: 0, failed: 1, new_baselines: 1 });
    expect(first.notes.join(" ")).toContain("Look at the images before you commit them");
    expect(await run({ files: ["tests/look.spec.ts"] })).toMatchObject({ status: "passed", passed: 1, new_baselines: 0, notes: [] });

    files({ "page.html": PAGE("navy") });
    const result = await run();
    expect(result).toMatchObject({
      status: "failed", passed: 1, failed: 2, flaky: 1, skipped: 1, did_not_run: 0, new_baselines: 0,
      playwright: { version: BUNDLED_VERSION, from: "project" },
    });
    const [look, total] = [...result.failures].sort((a, b) => a.file.localeCompare(b.file));
    expect(look).toMatchObject({ file: "tests/look.spec.ts", line: 5, title: "looks the same" });
    expect(look!.error).toMatch(/pixels/);
    expect(total).toMatchObject({ file: "tests/shop.spec.ts", line: 14, title: "checkout › shows the total", diff: null });
    for (const file of [look!.diff, look!.trace, total!.trace, total!.screenshot, result.report, result.results]) {
      expect(fs.statSync(path.join(dir, file!)).size, file!).toBeGreaterThan(0);
    }

    // The same tests, started without PixelCheck.
    const own = path.join(work, "own.json");
    const direct = spawnSync(process.execPath, [path.join(BUNDLED, "cli.js"), "test", "--reporter=json", `--output=${path.join(work, "own")}`], {
      cwd: dir, encoding: "utf8", env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: own, PLAYWRIGHT_JSON_OUTPUT_NAME: own },
    });
    expect(direct.status).toBe(1);
    const { stats } = JSON.parse(fs.readFileSync(own, "utf8")) as { stats: Record<string, number> };
    expect({ expected: result.passed, unexpected: result.failed, flaky: result.flaky, skipped: result.skipped })
      .toEqual({ expected: stats.expected, unexpected: stats.unexpected, flaky: stats.flaky, skipped: stats.skipped });

    expect(await run({ files: ["tests/look.spec.ts"], updateBaselines: true })).toMatchObject({ status: "passed", passed: 1 });
    expect(await run({ files: ["tests/look.spec.ts"] })).toMatchObject({ status: "passed", passed: 1 });
  });
});

describe("the kinds of project", () => {
  const LOGIN = `import { test, expect } from "@playwright/test";
import { greeting } from "@app/greeting";
test("greets", async ({ page }) => {
  await page.setContent("<h1>" + greeting + "</h1>");
  await expect(page.getByRole("heading")).toHaveText("Hello");
});`;
  /** Path aliases in a tsconfig that takes them from another one, next to the tests. */
  const ALIASES = {
    "tsconfig.base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@app/*": ["./src/*"] } } }),
    "tests/e2e/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json" }),
    "src/greeting.ts": `export const greeting: string = "Hello";`,
    "tests/e2e/login.spec.ts": LOGIN,
  };
  const passed = (from: "project" | "pixelcheck", version = BUNDLED_VERSION) => ({ status: "passed", passed: 1, playwright: { version, from } });

  for (const type of ["module", "commonjs"]) {
    it(`without Playwright, with its own path aliases, "type": "${type}"`, async () => {
      files({ "package.json": JSON.stringify({ type }), ...ALIASES });
      expect(await run()).toMatchObject(passed("pixelcheck"));
      // Nothing but the reports was added.
      expect(fs.readdirSync(dir).sort()).toEqual(["package.json", "reports", "src", "tests", "tsconfig.base.json"]);
    });
  }

  it("without Playwright, with tests in plain JavaScript", async () => {
    files({ "e2e/a.test.js": `const { test, expect } = require("@playwright/test");\ntest("adds", () => { expect(1 + 1).toBe(2); });` });
    expect(await run()).toMatchObject(passed("pixelcheck"));
  });

  it("with the same Playwright installed", async () => {
    files({ "package.json": "{}", ...ALIASES });
    linkPlaywright();
    expect(await run()).toMatchObject(passed("project"));
  });

  it("with another copy installed, which is the one that runs", async () => {
    files({ "package.json": "{}", ...ALIASES });
    const modules = path.join(dir, "node_modules");
    fs.cpSync(BUNDLED, path.join(modules, "playwright"), { recursive: true, dereference: true });
    fs.cpSync(path.resolve("node_modules/@playwright/test"), path.join(modules, "@playwright/test"), { recursive: true, dereference: true });
    fs.symlinkSync(path.resolve("node_modules/playwright-core"), path.join(modules, "playwright-core"), "junction");
    const manifest = path.join(modules, "@playwright/test/package.json");
    fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace(`"version": "${BUNDLED_VERSION}"`, '"version": "1.40.0"'));
    files({
      "tests/e2e/which.spec.ts": `import { test, expect } from "@playwright/test";
import { createRequire } from "node:module";
test("is the project's", () => {
  expect(createRequire(__filename).resolve("playwright/test")).toContain(${JSON.stringify(modules)});
  expect(process.argv.join(" ") + process.env.PW_TEST_SOURCE).not.toContain(${JSON.stringify(BUNDLED)});
});`,
    });
    expect(await run()).toMatchObject({ ...passed("project", "1.40.0"), passed: 2 });
  });

  it("without the browser, says which command installs it and does not call the tests failed", async () => {
    files({ "tests/e2e/login.spec.ts": LOGIN.replace('import { greeting } from "@app/greeting";', 'const greeting = "Hello";') });
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", path.join(work, "no-browsers"));
    const result = await run();
    expect(result).toMatchObject({ status: "error", passed: 0 });
    expect(result.error).toContain("Run `pixelcheck install`.");
  });
});

describe("the command", () => {
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, "test", ...args], { cwd: dir, encoding: "utf8", env: process.env });

  it("runs the example test that --init writes, and exits with 2 before there is one", () => {
    files({ "package.json": "{}" });
    const none = cli();
    expect([none.status, none.stderr]).toEqual([2, expect.stringContaining("pixelcheck test --init")]);
    expect(cli("--init").status).toBe(0);
    const ran = cli();
    expect([ran.status, ran.stdout]).toEqual([0, expect.stringContaining("1 passed, 0 failed, 0 flaky, 0 skipped")]);
    files({ "tests/e2e/example.spec.ts": fs.readFileSync(path.join(dir, "tests/e2e/example.spec.ts"), "utf8").replace('"Welcome");\n});', '"Goodbye", { timeout: 300 });\n});') });
    expect(cli().status).toBe(1);
  });
});

// Windows ends a tree by its root and has no `ps`; the unit tests cover the stop itself there.
describe.skipIf(process.platform === "win32")("nothing is left running", () => {
  let child: ChildProcess | undefined;
  /** Every process of the run, listed while its tests are open. */
  let started: number[] = [];
  afterEach(() => {
    // Only a failing test leaves something here; it must not stay on the machine.
    if (child?.exitCode === null) child.kill("SIGKILL");
    if (started.length > 0) for (const pid of running(started)) process.kill(pid, "SIGKILL");
    child = undefined;
    started = [];
  });

  /** Two tests that never end, each with a browser, and a web server. The arguments add code to them. */
  async function endless(server = "", config = "", inTest = ""): Promise<void> {
    const port = await freePort();
    files({
      "package.json": "{}",
      "server.cjs": `${server}
require("node:http").createServer((_, res) => res.end("<h1>Shop</h1>")).listen(${port}, "127.0.0.1");`,
      "playwright.config.ts": `export default { testDir: "tests", workers: 2, fullyParallel: true, timeout: 0,
  webServer: { command: "node server.cjs", url: "http://127.0.0.1:${port}" }, ${config} };`,
      "tests/endless.spec.ts": `import { test } from "@playwright/test";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
for (const name of ["one", "two"]) test(name, async ({ page }) => {
  await page.goto("http://127.0.0.1:${port}");
  ${inTest}
  fs.writeFileSync(name + ".opened", "");
  await new Promise(() => {});
});`,
    });
  }
  const bothOpened = () =>
    vi.waitFor(() => expect(["one", "two"].every((name) => fs.existsSync(path.join(dir, `${name}.opened`)))).toBe(true), {
      timeout: 40_000, interval: 100,
    });

  /** Nothing in this project stops when it is asked to, and each test starts a process of its own as well. */
  async function stubborn(): Promise<void> {
    files({ "teardown.ts": "export default () => new Promise(() => setInterval(() => {}, 1000));" });
    await endless(
      `for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => {});`,
      `globalTeardown: "./teardown.ts"`,
      `spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });`,
    );
  }
  const listStarted = async (): Promise<void> => {
    await bothOpened();
    started = processesUnder(process.pid).filter((pid) => pid !== process.pid);
    // The runner, two workers with a helper each, the server, and two browsers of several processes.
    expect(started.length).toBeGreaterThan(10);
  };

  it("three seconds after a run is cancelled", async () => {
    await stubborn();
    const cancel = new AbortController();
    const result = run({ signal: cancel.signal });
    result.catch(() => {});
    await listStarted();
    const at = performance.now();
    cancel.abort();
    await expect(result).rejects.toBeInstanceOf(CallCancelledError);
    expect(running(started)).toEqual([]);
    expect(performance.now() - at).toBeLessThan(3_000);
  });

  it("after a run that reached its time limit", async () => {
    await stubborn();
    const result = run({ timeLimitMs: 15_000 });
    await listStarted();
    expect((await result).status).toBe("timed_out");
    expect(running(started)).toEqual([]);
  });

  it("soon after PixelCheck itself was killed", async () => {
    await endless();
    child = spawn(process.execPath, [CLI, "test"], { cwd: dir, stdio: "ignore", env: process.env });
    await bothOpened();
    started = processesUnder(child.pid!);
    expect(started.length).toBeGreaterThan(8);
    child.kill("SIGKILL");
    await vi.waitFor(() => expect(running(started)).toEqual([]), { timeout: 10_000, interval: 200 });
  });
});
