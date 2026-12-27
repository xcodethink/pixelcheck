/**
 * A run in a browser that was named: what Playwright is told, when a
 * browser that is not there is noticed, and the home folder Firefox and
 * WebKit get. The runner is a stand-in (fake-project.ts); the browsers
 * themselves are in tests/integration/test-runner-browsers.test.ts.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { projectsIn } from "../../src/core/test-runner/browser-choice.js";
import { deleteFolders } from "../../src/core/test-runner/browser-folders.js";
import { runnerPreload } from "../../src/core/test-runner/module-hook.js";
import { runTests, type RunTestsOptions } from "../../src/core/test-runner/run.js";
import { OWNER_FILE } from "../../src/core/temp-dir.js";
import { fakeProject, resultsJson, writeFile, type FakeProject } from "./fake-project.js";

let work: string;
let project: FakeProject;

beforeEach(() => {
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "test-browser-")));
  vi.stubEnv("PIXELCHECK_HOME", path.join(work, "home"));
  vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", path.join(work, "browsers"));
  project = fakeProject({ "tests/e2e/a.spec.ts": "" });
  project.plan({ results: resultsJson(path.join(project.dir, "tests/e2e"), [{ title: "opens", outcome: "passed" }]) });
});
afterEach(() => {
  vi.unstubAllEnvs();
  project.remove();
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const run = (opts: Partial<RunTestsOptions> = {}) => runTests({ projectDir: project.dir, output: "file", ...opts });

/** The list of browsers that comes with the project's own Playwright. */
function ownCore(): void {
  const core = path.join(project.dir, "node_modules", "playwright-core");
  writeFile(core, "package.json", JSON.stringify({ name: "playwright-core", version: "9.9.9" }));
  const browsers = [
    { name: "firefox", revision: "12" },
    { name: "webkit", revision: "34", revisionOverrides: { "mac14-arm64": "30" } },
  ];
  writeFile(core, "browsers.json", JSON.stringify({ browsers }));
}
const installed = (folder: string): void => writeFile(path.join(work, "browsers", folder), "INSTALLATION_COMPLETE", "");

describe("the browser that is named", () => {
  it("is what Playwright runs the tests in, and the result says so", async () => {
    const result = await run({ browser: "firefox" });
    expect(project.started()!.args).toContain("--browser=firefox");
    expect(result).toMatchObject({ status: "passed", browser: "firefox" });
  });

  it("changes nothing when it is Chromium, so that the baseline images stay the same ones", async () => {
    for (const opts of [{}, { browser: "chromium" }] as const) {
      const result = await run(opts);
      expect(project.started()!.args.join(" ")).not.toContain("browser");
      expect(result).not.toHaveProperty("browser");
    }
  });

  it("chooses among the projects of a configuration that has them, which keep their settings", () => {
    const projects = [
      { name: "setup", browser: "chromium" },
      { name: "Desktop Firefox", browser: "firefox" },
      { name: "Small Firefox", browser: "firefox" },
    ];
    expect(projectsIn("firefox", projects)).toEqual(["--project=Desktop Firefox", "--project=Small Firefox"]);
    expect(projectsIn("chromium", projects)).toEqual(["--project=setup"]);
    expect(projectsIn("webkit", projects)).toBeNull();
  });

  it("is left to a configuration that has only that one, and takes the place of the one in a configuration without projects", () => {
    expect(projectsIn("firefox", [{ name: "", browser: "firefox" }])).toEqual([]);
    expect(projectsIn("firefox", [{ name: "a", browser: "firefox" }, { name: "b", browser: "firefox" }])).toEqual([]);
    expect(projectsIn("chromium", [{ name: "", browser: "firefox" }])).toEqual(["--browser=chromium"]);
    expect(projectsIn("webkit", [{ name: "only", browser: "firefox" }])).toBeNull();
    // Playwright did not say: it is asked for the browser, and says itself what is wrong.
    expect(projectsIn("webkit", null)).toEqual(["--browser=webkit"]);
  });
});

describe("a browser that is not installed", () => {
  it("is said within a second, with the command for the copy of Playwright that runs, and nothing starts", async () => {
    ownCore();
    const at = performance.now();
    const own = await run({ browser: "firefox" });
    expect(performance.now() - at).toBeLessThan(1_000);
    expect(own).toMatchObject({ status: "error", passed: 0, browser: "firefox", playwright: null });
    expect(own.error).toBe("Firefox is not installed. This project uses its own Playwright 9.9.9: run `npx playwright install firefox` in it.");
    expect(project.started()).toBeNull();

    const plain = path.join(work, "plain");
    writeFile(plain, "tests/e2e/a.spec.ts", "");
    const shipped = await run({ projectDir: plain, browser: "webkit" });
    expect(shipped).toMatchObject({ status: "error", browser: "webkit" });
    expect(shipped.error).toBe("WebKit is not installed. Run `pixelcheck install webkit`.");
    expect(fs.readdirSync(plain)).toEqual(["tests"]);
  });

  it("is one of another version than this Playwright uses, or one whose download did not end", async () => {
    ownCore();
    installed("firefox-11");
    fs.mkdirSync(path.join(work, "browsers", "firefox-12"), { recursive: true });
    expect(await run({ browser: "firefox" })).toMatchObject({ status: "error" });
    installed("firefox-12");
    expect(await run({ browser: "firefox" })).toMatchObject({ status: "passed" });
  });

  it("is not one that is there as the build made for this system", async () => {
    ownCore();
    installed("webkit_mac14_arm64_special-30");
    expect(await run({ browser: "webkit" })).toMatchObject({ status: "passed" });
  });

  it("is named with its command too when only the tests find out", async () => {
    const missing = (at: string) =>
      resultsJson(project.dir, [{ title: "a", outcome: "failed", error: `Error: browserType.launch: Executable doesn't exist at ${at}` }]);
    project.plan({ results: missing("/c/webkit-2413/pw_run.sh"), exitCode: 1 });
    expect((await run()).error).toContain("run `npx playwright install webkit` in it.");
  });
});

describe("the home folder", () => {
  /** What a program sees that the runner's process starts from `folder`. */
  function homeSeenIn(folder: string, homes: string, env: NodeJS.ProcessEnv = process.env): Record<string, string | null> {
    // A program in a folder named like a browser's, which is only a link to Node's own.
    const bin = path.join(work, folder);
    fs.symlinkSync(path.dirname(process.execPath), bin, "junction");
    const program = path.join(bin, path.basename(process.execPath));
    const says = "console.log(JSON.stringify({home: process.env.HOME ?? null, mac: process.env.CFFIXED_USER_HOME ?? null, config: process.env.XDG_CONFIG_HOME ?? null, there: require('fs').existsSync(process.env.HOME ?? '')}))";
    const script = `require("node:child_process").spawn(${JSON.stringify(program)}, ["-e", ${JSON.stringify(says)}], { env: ${JSON.stringify(env === process.env ? null : env)} ?? process.env, stdio: "inherit" })`;
    const { stdout, stderr } = spawnSync(process.execPath, ["--import", runnerPreload({}, homes), "-e", script], {
      encoding: "utf8",
      env: { ...process.env, XDG_CONFIG_HOME: "/config" },
    });
    expect(stderr).toBe("");
    return JSON.parse(stdout) as Record<string, string | null>;
  }

  it("of Firefox and WebKit is one of their own for each start, and nothing else gets it", () => {
    const homes = path.join(work, "homes");
    fs.mkdirSync(homes);
    for (const folder of ["firefox-1589", "webkit_mac14_arm64_special-2251"]) {
      const seen = homeSeenIn(folder, homes);
      expect(path.dirname(seen.home!), folder).toBe(homes);
      expect(seen).toMatchObject({ mac: seen.home, config: null, there: true });
    }
    expect(fs.readdirSync(homes)).toHaveLength(2);
    expect(homeSeenIn("chromium-1260", homes)).toMatchObject({ home: process.env.HOME ?? null, config: "/config" });
    expect(homeSeenIn("firefox-tools", homes)).toMatchObject({ home: process.env.HOME ?? null, config: "/config" });
    expect(fs.readdirSync(homes)).toHaveLength(2);
  });

  it("stays the one the project gave the browser itself", () => {
    const homes = path.join(work, "homes");
    fs.mkdirSync(homes);
    expect(homeSeenIn("firefox-1589", homes, { ...process.env, HOME: work })).toMatchObject({ home: work });
    expect(fs.readdirSync(homes)).toEqual([]);
  });

  it("is deleted, and with it the folders Playwright made for browsers that had to be killed, and nothing else", async () => {
    const root = fs.mkdtempSync(path.join(work, "homes-"));
    const prefixes = ["playwright_firefoxdev_profile-", "playwright_webkitdev_profile-", "playwright-artifacts-", "my-"];
    // Playwright's own files reach the function through the module.
    const script = `const fs = require("node:fs"); (async () => {
      for (const prefix of ${JSON.stringify(prefixes)}) console.log(await fs.promises.mkdtemp(${JSON.stringify(work + path.sep)} + prefix));
    })();`;
    const { stdout, stderr } = spawnSync(process.execPath, ["--import", runnerPreload({}, root), "-e", script], { encoding: "utf8" });
    expect(stderr).toBe("");
    const made = stdout.trim().split(/\r?\n/);
    expect(made).toHaveLength(4);
    // What a later PixelCheck goes by, if this one is killed.
    const owner = (dir: string) => fs.existsSync(path.join(dir, OWNER_FILE)) && JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8")).pid;
    expect(made.map(owner)).toEqual([process.pid, process.pid, process.pid, false]);
    fs.appendFileSync(path.join(root, "playwright.txt"), `${made[3]}\nplaywright_firefoxdev_profile-relative\n`);
    await deleteFolders(root);
    expect([root, ...made].map((dir) => fs.existsSync(dir))).toEqual([false, false, false, false, true]);
  });

  it("is not left by a run that ended", async () => {
    vi.stubEnv("TMPDIR", work);
    vi.stubEnv("TEMP", work);
    await run({ browser: "firefox" });
    const preload = project.started()!.execArgv.join(" ");
    expect(decodeURIComponent(preload)).toContain("pixelcheck-home-");
    expect(fs.readdirSync(work).filter((name) => name.startsWith("pixelcheck-home-"))).toEqual([]);
  });
});
