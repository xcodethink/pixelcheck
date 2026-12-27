/** `pixelcheck test`: exit codes, option values and `--init`. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testCommand, type TestCommandOptions } from "../../src/commands/test.js";
import { fakeProject, resultsJson, type FakeProject, type ReportedTest } from "./fake-project.js";

let home: string;
let project: FakeProject;
let out: string[];
let err: string[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "test-command-home-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  project = fakeProject();
  out = [];
  err = [];
});
afterEach(() => {
  vi.unstubAllEnvs();
  project.remove();
  fs.rmSync(home, { recursive: true, force: true });
});

const command = (opts: TestCommandOptions = {}, files: string[] = []) =>
  testCommand(files, opts, { out: (l) => out.push(l), err: (l) => err.push(l) }, project.dir);
const results = (...tests: ReportedTest[]) => resultsJson(path.join(project.dir, "tests/e2e"), tests);

describe("the exit code", () => {
  it("is 0 when all pass, and when some passed only when run again", async () => {
    project.plan({ results: results({ title: "a", outcome: "passed" }) });
    expect(await command()).toBe(0);
    project.plan({ results: results({ title: "a", outcome: "flaky" }) });
    expect(await command()).toBe(0);
    expect(out).toContain("0 passed, 0 failed, 1 flaky, 0 skipped (Playwright 9.9.9, the project's own)");
  });

  it("comes with the browser the tests ran in when that is not Chromium", async () => {
    project.plan({ results: results({ title: "a", outcome: "passed" }) });
    expect(await command({ browser: "firefox" })).toBe(0);
    expect(out).toContain("1 passed, 0 failed, 0 flaky, 0 skipped in Firefox (Playwright 9.9.9, the project's own)");
  });

  it("is 1 when a test failed", async () => {
    project.plan({ results: results({ title: "a", outcome: "failed" }), exitCode: 1 });
    expect(await command()).toBe(1);
  });

  it("is 2 when there is no test, no result, or a file that is not there", async () => {
    project.plan({ results: results() });
    expect(await command()).toBe(2);
    project.plan({ results: results({ title: "a", outcome: "skipped" }) });
    expect(await command()).toBe(2);
    project.plan({});
    expect(await command()).toBe(2);
    expect(await command({}, ["tests/e2e/none.spec.ts"])).toBe(2);
    expect(err.at(-1)).toContain('There is no "tests/e2e/none.spec.ts"');
  });

  it("is 130 when the run is interrupted, and no listener stays", async () => {
    const before = process.listenerCount("SIGINT");
    project.plan({ hang: true });
    const running = command();
    await vi.waitFor(() => expect(project.started()).not.toBeNull(), { timeout: 10_000 });
    process.emit("SIGINT");
    expect(await running).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

describe("option values", () => {
  it("are checked before anything starts", async () => {
    for (const [opts, says] of [
      [{ workers: "0" }, "--workers takes a whole number from 1 to 64"],
      [{ workers: "many" }, "--workers takes"],
      [{ retries: "1.5" }, "--retries takes a whole number from 0 to 10"],
      [{ timeLimit: "31" }, "--time-limit takes a number from 0.1 to 30"],
      [{ timeLimit: "" }, "--time-limit takes"],
      [{ browser: "safari" }, '--browser takes chromium, firefox or webkit, not "safari".'],
    ] as Array<[TestCommandOptions, string]>) {
      expect(await command(opts), JSON.stringify(opts)).toBe(2);
      expect(err.at(-1)).toContain(says);
    }
    expect(project.started()).toBeNull();
  });
});

describe("--init", () => {
  const init = async (files: Record<string, string>) => {
    const target = fakeProject(files);
    try {
      expect(await testCommand([], { init: true }, { out: (l) => out.push(l), err: () => {} }, target.dir)).toBe(0);
      const read = (file: string) => {
        const full = path.join(target.dir, file);
        return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
      };
      return { config: read("playwright.config.ts"), example: read("tests/e2e/example.spec.ts"), read };
    } finally {
      target.remove();
    }
  };

  it("writes a configuration and an example test", async () => {
    const { config, example } = await init({ "package.json": "{}" });
    expect(config).toContain('testDir: "tests/e2e"');
    expect(example).toContain('from "@playwright/test"');
    expect(out.join("\n")).toContain("Created playwright.config.ts");
  });

  it("changes nothing that is there", async () => {
    const own = await init({ "playwright.config.ts": "// mine" });
    expect(own).toMatchObject({ config: "// mine", example: null });
    const withTests = await init({ "e2e/login.spec.ts": "// mine" });
    expect(withTests.config).toContain('testDir: "e2e"');
    expect(withTests).toMatchObject({ example: null });
    // Unit tests in tests/ are not Playwright's.
    const unit = await init({ "tests/unit.test.ts": "" });
    expect(unit.config).toContain('testDir: "tests/e2e"');
    expect(unit.example).not.toBeNull();
  });
});
