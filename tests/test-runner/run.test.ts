/**
 * What PixelCheck does around the runner: which files it asks for, what the
 * test process may see, when it is stopped, and what is said when there is
 * no usable result. The runner here is a stand-in (fake-project.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CallCancelledError } from "../../src/core/call-scope.js";
import { pidInUse } from "../../src/core/process-identity.js";
import { defaultWorkers, MAX_TIME_LIMIT_MS, runTests, testEnvironment, type RunTestsOptions } from "../../src/core/test-runner/run.js";
import { runTestsTool } from "../../src/mcp/tools/run-tests.js";
import { fakeProject, resultsJson, type FakeProject } from "./fake-project.js";

/** How long a run waits for the one before it to end. Undefined: as long as it does outside the tests. */
const previousRun = vi.hoisted(() => ({ waitMs: undefined as number | undefined }));
vi.mock("../../src/core/file-lock.js", async (original) => {
  const real = await original<typeof import("../../src/core/file-lock.js")>();
  const withFileLock: typeof real.withFileLock = (file, fn, options) =>
    real.withFileLock(file, fn, previousRun.waitMs === undefined ? options : { ...options, timeoutMs: previousRun.waitMs });
  return { ...real, withFileLock };
});

let home: string;
let project: FakeProject;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "test-runner-home-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  project = fakeProject({ "tests/e2e/a.spec.ts": "expect(1); expect(2);", "tests/e2e/b (1).spec.ts": "" });
});
afterEach(() => {
  previousRun.waitMs = undefined;
  vi.unstubAllEnvs();
  project.remove();
  fs.rmSync(home, { recursive: true, force: true });
});

const run = (opts: Partial<RunTestsOptions> = {}) => runTests({ projectDir: project.dir, output: "file", ...opts });
const onePassed = () => resultsJson(path.join(project.dir, "tests/e2e"), [{ title: "opens", outcome: "passed" }]);
const oneFailed = () => resultsJson(path.join(project.dir, "tests/e2e"), [{ title: "opens", outcome: "failed" }]);

describe("a run", () => {
  it("reports what the results file says, and where the report is", async () => {
    project.plan({ results: onePassed(), report: true });
    const result = await run();
    expect(result).toMatchObject({ status: "passed", passed: 1, assertions: 2, notes: [], playwright: { version: "9.9.9", from: "project" } });
    expect(result.report).toMatch(/^reports\/tests\/[^/]+\/report\/index\.html$/);
    expect(result.results).toMatch(/^reports\/tests\/[^/]+\/results\.json$/);
    for (const file of [result.report!, result.results!]) expect(fs.existsSync(path.join(project.dir, file))).toBe(true);
    expect(fs.readFileSync(path.join(project.dir, "reports/tests/.gitignore"), "utf8")).toMatch(/^\*$/m);
  });

  it("starts in the project folder, with the options given and nothing that updates baselines", async () => {
    project.plan({ results: onePassed() });
    await run({ grep: "--checkout", workers: 3, retries: 1 });
    const { args, cwd } = project.started()!;
    expect(fs.realpathSync(cwd)).toBe(project.dir);
    expect(args[0]).toBe("test");
    expect(args).toEqual(expect.arrayContaining(["--grep=--checkout", "--workers=3", "--retries=1", "--reporter=list,json,html", "--pass-with-no-tests"]));
    expect(args.join(" ")).not.toContain("snapshots");
  });

  it("updates the baselines only when told to, without taking the next word for the option's value", async () => {
    project.plan({ results: onePassed() });
    await run({ updateBaselines: true, files: ["tests/e2e/a.spec.ts"] });
    const { args } = project.started()!;
    expect(args[args.indexOf("--update-snapshots") + 1]).toMatch(/^--/);
  });

  it("uses the project's configuration, with its number of workers", async () => {
    project.write("playwright.config.ts", "");
    project.plan({ results: onePassed() });
    await run();
    const { args } = project.started()!;
    expect(args).toContain(`--config=${path.join(project.dir, "playwright.config.ts")}`);
    expect(args.join(" ")).not.toContain("--workers");
  });

  it("without a configuration, uses the first test folder there is and keeps the trace of a failure", async () => {
    const other = fakeProject({ "e2e/a.spec.ts": "", "tests/unit.test.ts": "" });
    try {
      other.plan({ results: resultsJson(path.join(other.dir, "e2e"), [{ title: "opens", outcome: "passed" }]) });
      await run({ projectDir: other.dir });
      const config = other.started()!.args.find((a) => a.startsWith("--config="))!.slice("--config=".length);
      const text = fs.readFileSync(config, "utf8");
      expect(JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1))).toEqual({
        testDir: path.join(other.dir, "e2e"),
        workers: defaultWorkers(),
        use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
      });
    } finally {
      other.remove();
    }
  });

  it("runs at most four tests at once by default, on half of the cores", () => {
    expect([1, 2, 6, 8, 64].map((cores) => defaultWorkers(cores))).toEqual([1, 1, 3, 4, 4]);
  });
});

describe("the files of a run", () => {
  const filters = () => project.started()!.args.slice(1).filter((a) => !a.startsWith("--"));

  it("are matched by their exact path, with characters that mean something in a pattern", async () => {
    project.plan({ results: onePassed() });
    await run({ files: ["tests/e2e/b (1).spec.ts", "./tests/e2e/a.spec.ts:14", "tests/e2e"] });
    const [b, a, folder] = filters();
    const at = (...names: string[]) => path.join(project.dir, ...names);
    expect(new RegExp(b!).test(at("tests", "e2e", "b (1).spec.ts"))).toBe(true);
    expect(new RegExp(b!).test(at("tests", "e2e", "b 1.spec.ts"))).toBe(false);
    expect(a).toMatch(/:14$/);
    expect(new RegExp(a!.replace(/:14$/, "")).test(at("tests", "e2e", "a.spec.ts"))).toBe(true);
    expect(new RegExp(a!.replace(/:14$/, "")).test(at("tests", "e2e", "a.spec.tsx"))).toBe(false);
    expect(new RegExp(folder!).test(at("tests", "e2e", "a.spec.ts"))).toBe(true);
    expect(new RegExp(folder!).test(at("tests", "e2e-old", "a.spec.ts"))).toBe(false);
  });

  it("must be in the project: nothing starts for one that is outside, linked outside, missing or an option", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-"));
    fs.writeFileSync(path.join(outside, "x.spec.ts"), "");
    fs.symlinkSync(outside, path.join(project.dir, "linked"), "junction");
    try {
      for (const file of ["../x.spec.ts", outside, path.join(outside, "x.spec.ts"), "linked/x.spec.ts", "/", "tests/e2e/none.spec.ts", "--config=/tmp/x.ts"]) {
        const result = await run({ files: [file] });
        expect(result, file).toMatchObject({ status: "error", playwright: null });
        expect(result.error, file).toMatch(/outside the project folder|There is no/);
      }
      expect(project.started()).toBeNull();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("the environment of the tests", () => {
  it("has the project's own variables and none of PixelCheck's keys", async () => {
    project.plan({ results: onePassed() });
    project.write(".env", "TEST_PASSWORD=from-file\nSHOP_TOKEN=abc\nSLACK_WEBHOOK=https://hooks.example/1\nNODE_OPTIONS=--inspect\n");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-test-value");
    vi.stubEnv("ANTHROPIC_AUTH_TOKEN", "auth-value");
    vi.stubEnv("ADMIN_COOKIE", "admin-value");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "bot-value");
    vi.stubEnv("MY_OWN_SETTING", "kept");
    await run();
    const { env } = project.started()!;
    expect(env).toMatchObject({ TEST_PASSWORD: "from-file", SHOP_TOKEN: "abc", MY_OWN_SETTING: "kept" });
    for (const name of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ADMIN_COOKIE", "TELEGRAM_BOT_TOKEN", "SLACK_WEBHOOK"]) {
      expect(env, name).not.toHaveProperty(name);
    }
    expect(env.NODE_OPTIONS ?? "").not.toContain("--inspect");
  });

  it("drops a key written in another letter case, which Windows reads the same", () => {
    expect(testEnvironment(project.dir, { anthropic_api_key: "x", Path: "/bin" })).toEqual({ Path: "/bin" });
  });
});

describe("a run without a usable result", () => {
  it("is not passed when the runner wrote no results, even if it ended without an error", async () => {
    project.plan({ print: "\u001b[31mError: Cannot find module './setup'\u001b[39m", exitCode: 0 });
    const result = await run();
    expect(result).toMatchObject({ status: "error", passed: 0, detail: "Error: Cannot find module './setup'", results: null });
    expect(result.error).toMatch(/ended with exit code 0 and wrote no results\. What it printed is in reports\/tests\/.+\/output\.log/);
  });

  it("is not passed when the results file is cut short", async () => {
    project.plan({ results: onePassed().slice(0, -20), exitCode: 0 });
    const result = await run();
    expect(result).toMatchObject({ status: "error", passed: 0 });
    expect(result.error).toContain("not complete");
  });

  it("is no_tests when nothing matched, and says what was asked for", async () => {
    project.plan({ results: resultsJson(project.dir, []) });
    const result = await run({ files: ["tests/e2e/a.spec.ts"], grep: "nope" });
    expect(result).toMatchObject({ status: "no_tests", passed: 0 });
    expect(result.error).toContain('No test was found in tests/e2e for the files tests/e2e/a.spec.ts and the pattern "nope"');
  });

  it("is no_tests in a project without tests, and says how to get one", async () => {
    const empty = fakeProject({ "src/index.ts": "" });
    try {
      const result = await run({ projectDir: empty.dir });
      expect(result).toMatchObject({ status: "no_tests", playwright: null });
      expect(result.error).toContain("pixelcheck test --init");
      expect(empty.started()).toBeNull();
      expect(fs.existsSync(path.join(empty.dir, "reports"))).toBe(false);
    } finally {
      empty.remove();
    }
  });

  it("says how to install the browser for the copy of Playwright that lacks it", async () => {
    project.plan({
      results: resultsJson(project.dir, [{ title: "a", outcome: "failed", error: "Error: browserType.launch: Executable doesn't exist at /c/chromium-1/chrome" }]),
      exitCode: 1,
    });
    const result = await run();
    expect(result).toMatchObject({ status: "error" });
    expect(result.error).toContain("This project uses its own Playwright 9.9.9: run `npx playwright install` in it.");
  });
});

describe("stopping a run", () => {
  const untilStarted = async (): Promise<number> => {
    await vi.waitFor(() => expect(project.started()).not.toBeNull(), { timeout: 10_000 });
    return project.started()!.pid;
  };

  it("ends the runner when the call is cancelled, and throws", async () => {
    project.plan({ hang: true });
    const cancel = new AbortController();
    const running = run({ signal: cancel.signal });
    const pid = await untilStarted();
    cancel.abort();
    await expect(running).rejects.toBeInstanceOf(CallCancelledError);
    expect(pidInUse(pid)).toBe(false);
  });

  it("starts nothing for a call that is already cancelled", async () => {
    await expect(run({ signal: AbortSignal.abort() })).rejects.toBeInstanceOf(CallCancelledError);
    expect(project.started()).toBeNull();
  });

  it("ends it at its time limit, and does not call the finished part passed", async () => {
    project.plan({ results: onePassed(), hang: true });
    const result = await run({ timeLimitMs: 1_000 });
    expect(result).toMatchObject({ status: "timed_out", passed: 1 });
    expect(result.error).toContain("not every test has a result");
    expect(pidInUse(project.started()!.pid)).toBe(false);
    expect(MAX_TIME_LIMIT_MS).toBe(30 * 60_000);
  });

  it("allows one run at a time in a project", async () => {
    project.plan({ hang: true });
    const cancel = new AbortController();
    const first = run({ signal: cancel.signal });
    await untilStarted();
    vi.spyOn(process, "cwd").mockReturnValue(project.dir);
    // The refusal comes after the wait. All of it would take most of this test's time limit.
    previousRun.waitMs = 200;
    const [second, asked] = await Promise.all([run(), runTestsTool.handler({})]).finally(() => vi.mocked(process.cwd).mockRestore());
    expect(second).toMatchObject({ status: "error", playwright: null });
    expect(second.error).toContain("already running");
    expect(second.error).toMatch(/Wait for it to end, then retry\.$/);
    // The AI that started it has a job_id to ask with.
    expect(asked.isError).toBe(true);
    expect((JSON.parse(asked.content[0]!.text) as { error: string }).error).toMatch(/already running.* job_status with its job_id says when it has ended; then retry\.$/);
    // The next one waits for a cancelled run to be over, and is not refused.
    previousRun.waitMs = undefined;
    cancel.abort();
    project.plan({ results: oneFailed(), exitCode: 1 });
    const third = run();
    await expect(first).rejects.toBeInstanceOf(CallCancelledError);
    expect((await third).status).toBe("failed");
  });
});
