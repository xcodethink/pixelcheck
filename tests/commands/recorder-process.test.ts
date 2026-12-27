/**
 * The recorder that `pixelcheck record` starts: what it is given, and how it
 * ends. A stand-in for Playwright's command line tells what it got; no
 * browser is opened.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ cliDir: "", executable: "" }));
vi.mock("node:module", async (original) => {
  const real = await original<typeof import("node:module")>();
  const createRequire = (from: string | URL): NodeJS.Require => {
    const require = real.createRequire(from);
    const resolve = (id: string): string => (id === "playwright-core/package.json" ? `${fake.cliDir}/package.json` : require.resolve(id));
    return Object.assign((id: string) => require(id) as unknown, require, { resolve }) as unknown as NodeJS.Require;
  };
  return { ...real, createRequire, default: { ...real, createRequire } };
});
vi.mock("playwright", () => ({ chromium: { executablePath: () => fake.executable }, firefox: {}, webkit: {} }));

import { playwrightRecorder } from "../../src/commands/record.js";

/** Writes down how it was started; then does what the address says. */
const CLI = `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf("--output") + 1], JSON.stringify({ args, env: process.env, cwd: process.cwd(), pid: process.pid }));
if (args.at(-1).endsWith("/open")) setInterval(() => {}, 1000);
if (args.at(-1).endsWith("/broken")) { console.error("  at frame\\nbrowserType.launch: TargetClosedError: the window did not open\\n  at frame"); process.exit(3); }
`;
let dir: string;
let output: string;
const started = () => JSON.parse(fs.readFileSync(output, "utf8")) as { args: string[]; env: Record<string, string>; cwd: string; pid: number };
const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "recorder-")));
  output = path.join(dir, "recording.ts");
  fake.cliDir = dir;
  fake.executable = process.execPath;
  fs.writeFileSync(path.join(dir, "cli.js"), CLI);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the recorder's process", () => {
  it("gets none of PixelCheck's keys, and no setting that changes the test it writes or prints what is typed", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "blue horse");
    vi.stubEnv("DEBUG", "pw:*");
    vi.stubEnv("TEST_INSPECTOR_LANGUAGE", "python");
    vi.stubEnv("PW_CODEGEN_NO_INSPECTOR", "1");
    vi.stubEnv("SHOP_REGION", "north");
    expect(await playwrightRecorder().record("https://shop.example/cart", output, new AbortController().signal)).toEqual({ exitCode: 0, error: undefined });
    const { args, env, cwd } = started();
    expect(args).toEqual(["codegen", "--target", "playwright-test", "--output", output, "https://shop.example/cart"]);
    expect(cwd).toBe(dir);
    expect(env.SHOP_REGION).toBe("north");
    for (const name of ["ANTHROPIC_API_KEY", "DEBUG", "TEST_INSPECTOR_LANGUAGE", "PW_CODEGEN_NO_INSPECTOR"]) expect(env).not.toHaveProperty(name);
    expect(JSON.stringify(env)).not.toContain("blue horse");
  });

  it("is ended when the person stops it, and is gone then", async () => {
    const stop = new AbortController();
    const end = playwrightRecorder().record("https://shop.example/open", output, stop.signal);
    for (let i = 0; i < 500 && !fs.existsSync(output); i++) await new Promise((r) => setTimeout(r, 10));
    await vi.waitFor(() => expect(isRunning(started().pid)).toBe(true));
    stop.abort();
    expect((await end).exitCode).not.toBe(0);
    expect(isRunning(started().pid)).toBe(false);
  });

  it("is ended at once when it was stopped before it began", async () => {
    const { exitCode } = await playwrightRecorder().record("https://shop.example/open", output, AbortSignal.abort());
    expect(exitCode).not.toBe(0);
  });

  it("that fails tells the error it printed, without the lines around it", async () => {
    expect(await playwrightRecorder().record("https://shop.example/broken", output, new AbortController().signal)).toEqual({ exitCode: 3, error: "the window did not open" });
  });
});

describe("a computer that cannot record", () => {
  const on = (platform: NodeJS.Platform): void =>
    void vi.stubGlobal("process", new Proxy(process, { get: (target, key) => (key === "platform" ? platform : (Reflect.get(target, key) as unknown)) }));

  it("without the browser that has a window is told how to install it", () => {
    fake.executable = path.join(dir, "not-there");
    expect(playwrightRecorder().missing).toMatch(/not installed\. Install it with: pixelcheck install --headed$/);
  });

  it("without a screen is told so, on Linux only", () => {
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    on("darwin");
    expect(playwrightRecorder().missing).toBeNull();
    on("linux");
    expect(playwrightRecorder().missing).toMatch(/no screen.*neither DISPLAY nor WAYLAND_DISPLAY is set/);
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    expect(playwrightRecorder().missing).toBeNull();
    vi.stubEnv("WAYLAND_DISPLAY", "");
    vi.stubEnv("DISPLAY", ":0");
    expect(playwrightRecorder().missing).toBeNull();
  });
});
