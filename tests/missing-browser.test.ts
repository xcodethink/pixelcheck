/**
 * With no browser installed, `see` and `act` reply with what to do instead
 * of Playwright's `npx playwright install` banner (which can fetch a build
 * that does not match the one PixelCheck launches), and flag the reply
 * `isError`. Runs a child process with an empty PLAYWRIGHT_BROWSERS_PATH;
 * see tests/fixtures/missing-browser/probe.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

interface Reply {
  isError: boolean;
  text: string;
}
interface ProbeOutput {
  seeHeaded: Reply;
  actHeaded: Reply;
  healCallsAfterHeaded: number;
  seeHeadless: Reply;
  actHeadless: Reply;
  healCallsAfterHeadless: number;
}

let dir: string;
let out: ProbeOutput;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "missing-browser-"));
  const browsers = path.join(dir, "browsers");
  fs.mkdirSync(browsers);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PLAYWRIGHT_BROWSERS_PATH: browsers,
    PIXELCHECK_HOME: path.join(dir, "home"),
  };
  delete env.ANTHROPIC_API_KEY;
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const r = spawnSync(process.execPath, [tsxCli, path.resolve("tests/fixtures/missing-browser/probe.ts")], {
    env,
    encoding: "utf8",
    timeout: 90_000,
  });
  if (r.status !== 0) throw new Error(`probe exited ${r.status}: ${r.stderr}`);
  out = JSON.parse(r.stdout) as ProbeOutput;
}, 120_000);

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function errorOf(reply: Reply): string {
  return String((JSON.parse(reply.text) as { error: unknown }).error);
}

describe("no browser installed", () => {
  it.each(["seeHeaded", "actHeaded"] as const)("%s: asks for the visible browser, without healing", (key) => {
    const reply = out[key];
    expect(reply.isError).toBe(true);
    expect(errorOf(reply).split("\n")[0]).toBe(
      "The visible browser (full Chromium) is not installed. Ask the user to run `pixelcheck install --headed` in a terminal, or retry with headless: true.",
    );
    expect(reply.text).not.toMatch(/npx playwright install/);
    expect(out.healCallsAfterHeaded).toBe(0);
  });

  it.each(["seeHeadless", "actHeadless"] as const)("%s: tries to install, then says how to fix it", (key) => {
    const reply = out[key];
    expect(reply.isError).toBe(true);
    const [first, install, detail] = errorOf(reply).split("\n");
    expect(first).toBe(
      "The browser is not installed and installing it failed. Call the doctor tool with fix: true, or run `pixelcheck install` in a terminal, then retry.",
    );
    expect(first!.length).toBeLessThanOrEqual(200);
    expect(install).toBe("Install error: self-heal failed: getaddrinfo ENOTFOUND cdn.playwright.dev");
    expect(detail).toMatch(/^Detail: browserType\.launch: Executable doesn't exist at .*chromium_headless_shell-/);
    expect(reply.text).not.toMatch(/npx playwright install/);
  });

  it("each headless call tried the install once", () => {
    expect(out.healCallsAfterHeadless).toBe(2);
  });
});
