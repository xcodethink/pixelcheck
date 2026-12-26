/**
 * Installing a browser with the bundled Playwright: nothing else on the
 * machine changes, and what is said afterwards is what is there.
 */
import type { ExecFileSyncOptions } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: run,
}));

import { installFullChromium } from "../src/core/browser-install.js";
import { findBrowser, installOtherBrowser } from "../src/core/browser/other-browsers.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "install-other-"));
  vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", root);
  vi.stubEnv("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", undefined);
  run.mockReset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function plant(): void {
  const { executablePath } = findBrowser("firefox")!;
  fs.mkdirSync(path.dirname(executablePath), { recursive: true });
  fs.writeFileSync(executablePath, "");
}

/** What was run, and in which environment. */
function ran(): { args: string[]; env: NodeJS.ProcessEnv } {
  expect(run).toHaveBeenCalledTimes(1);
  const [command, args, options] = run.mock.calls[0] as [string, string[], ExecFileSyncOptions];
  expect(command).toBe(process.execPath);
  return { args, env: options.env! };
}

describe("installOtherBrowser", () => {
  it("runs the bundled Playwright for that browser alone", () => {
    run.mockImplementation(plant);
    expect(installOtherBrowser("firefox")).toMatchObject({ status: "installed", message: expect.stringMatching(/^Firefox /) });
    const { args, env } = ran();
    expect(args[0]).toMatch(/playwright-core[\\/]cli\.js$/);
    expect(args.slice(1)).toEqual(["install", "firefox"]);
    expect(env.PLAYWRIGHT_BROWSERS_PATH).toBe(root);
  });

  it("keeps the browsers that other projects on this machine use", () => {
    // Without this, Playwright deletes every browser no project it knows of asks for.
    run.mockImplementation(plant);
    installOtherBrowser("firefox");
    expect(ran().env.PLAYWRIGHT_SKIP_BROWSER_GC).toBe("1");
    run.mockReset();
    installFullChromium();
    expect(ran().env.PLAYWRIGHT_SKIP_BROWSER_GC).toBe("1");
  });

  it("says so when it was there already", () => {
    plant();
    expect(installOtherBrowser("firefox")).toMatchObject({ status: "already-present" });
  });

  it("fails when Playwright does", () => {
    run.mockImplementation(() => {
      throw new Error("Command failed: exit code 1");
    });
    expect(installOtherBrowser("firefox")).toMatchObject({ status: "error", message: expect.stringMatching(/Firefox.*exit code 1/) });
  });

  it("does not call it installed when it is not there afterwards", () => {
    expect(installOtherBrowser("firefox")).toMatchObject({ status: "error" });
    vi.stubEnv("PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD", "1");
    expect(installOtherBrowser("firefox")).toMatchObject({
      status: "error",
      message: expect.stringMatching(/PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD/),
    });
  });
});
