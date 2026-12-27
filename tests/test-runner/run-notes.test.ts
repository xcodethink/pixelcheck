/**
 * What a run says beside its counts: which baselines it wrote, where it
 * looked for tests, and which command installs a missing browser. The
 * Playwright that came with PixelCheck is replaced by the stand-in too.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const copy = vi.hoisted(() => ({ bundled: false }));
vi.mock("../../src/core/test-runner/resolve-playwright.js", async (original) => {
  const real = await original<typeof import("../../src/core/test-runner/resolve-playwright.js")>();
  return {
    ...real,
    resolvePlaywright: (dir: string) => ({ ...real.resolvePlaywright(dir), ...(copy.bundled ? { from: "pixelcheck", version: "1.2.3" } : {}) }),
  };
});

import { runTests, type RunTestsOptions } from "../../src/core/test-runner/run.js";
import { fakeProject, resultsJson, type FakeProject } from "./fake-project.js";

let home: string;
let project: FakeProject;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "run-notes-home-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  project = fakeProject({ "tests/e2e/a.spec.ts": "expect(1);", "checks/b.spec.ts": "" });
});
afterEach(() => {
  copy.bundled = false;
  vi.unstubAllEnvs();
  project.remove();
  fs.rmSync(home, { recursive: true, force: true });
});

const run = (opts: Partial<RunTestsOptions> = {}) => runTests({ projectDir: project.dir, output: "file", ...opts });
const failing = (...errors: string[]) =>
  project.plan({
    results: resultsJson(path.join(project.dir, "tests/e2e"), errors.map((error, i) => ({ title: `t${i}`, outcome: "failed", error }))),
    exitCode: 1,
  });

describe("baseline images that did not exist", () => {
  const missing = (name: string) => `Error: A snapshot doesn't exist at /p/${name}.png, writing actual.`;

  it("one: says that it was written and has to be looked at", async () => {
    failing(missing("home"));
    const { status, notes } = await run();
    expect(status).toBe("failed");
    expect(notes).toContain(
      "1 test had no baseline image, so one was written and it counts as failed. Look at the images before you commit them; the next run compares with them.",
    );
  });

  it("several: counts them, and not the other failures", async () => {
    failing(missing("home"), missing("cart"), "Error: expected 1 to be 2");
    const { notes } = await run();
    expect(notes.join("\n")).toContain("2 tests had no baseline image, so they were written and they count as failed.");
  });
});

describe("a missing browser, with the Playwright that comes with PixelCheck", () => {
  it.each([
    ["the headless browser", "/c/chromium_headless_shell-1187/chrome-mac/headless_shell", "Run `pixelcheck install`."],
    ["the full browser", "/c/chromium-1187/chrome-mac/Chromium", "Run `pixelcheck install chromium`."],
    ["another browser", "/c/firefox-1490/firefox/Nightly", "Run `pixelcheck install firefox`."],
    ["a browser it does not know", "/c/servo-7/servo", "Run `npx playwright@1.2.3 install`."],
  ])("%s", async (_name, executable, advice) => {
    copy.bundled = true;
    failing(`Error: browserType.launch: Executable doesn't exist at ${executable}`);
    const result = await run();
    expect(result).toMatchObject({ status: "error", playwright: { version: "1.2.3", from: "pixelcheck" } });
    expect(result.error).toMatch(new RegExp(`${advice.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
  });
});

describe("where the tests were looked for", () => {
  const noTests = () => project.plan({ results: resultsJson(project.dir, []) });

  it("names the configured folders when the project has a configuration", async () => {
    project.write("playwright.config.ts", "");
    noTests();
    expect((await run()).error).toMatch(/^No test was found in the folders its configuration names\. /);
  });

  it("looks in the whole project for a file that is outside the test folder", async () => {
    noTests();
    const result = await run({ files: ["checks/b.spec.ts"] });
    expect(result.error).toMatch(/^No test was found in the project for the files checks\/b\.spec\.ts\. /);
  });

  it("asks for all that is in a folder, and for the line of a file", async () => {
    noTests();
    await run({ files: ["tests/e2e", "tests/e2e/a.spec.ts:12"] });
    const [folder, file] = project.started()!.args.slice(1, 3);
    expect(path.join(project.dir, "tests/e2e/deep/x.spec.ts")).toMatch(new RegExp(folder));
    expect(path.join(project.dir, "tests/e2e-old/x.spec.ts")).not.toMatch(new RegExp(folder));
    expect(file).toMatch(/a\\\.spec\\\.ts\$:12$/);
  });
});
