/**
 * `pixelcheck install <component>`: install one thing by name, and nothing
 * else.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const installers = vi.hoisted(() => ({
  ensureHeadlessShell: vi.fn(),
  ensureFfmpeg: vi.fn(),
  installFullChromium: vi.fn(),
}));
vi.mock("../src/core/browser-install.js", async (importActual) => ({
  ...(await importActual<typeof import("../src/core/browser-install.js")>()),
  ...installers,
}));
const other = vi.hoisted(() => ({ installOtherBrowser: vi.fn() }));
vi.mock("../src/core/browser/other-browsers.js", () => other);
const agent = vi.hoisted(() => ({ installAgentComponent: vi.fn() }));
vi.mock("../src/commands/install-agent.js", () => agent);

import { resolveFfmpeg } from "../src/core/browser-install.js";
import { INSTALL_COMPONENTS, installAll, installComponent } from "../src/commands/install-components.js";

beforeEach(() => {
  for (const [name, fn] of Object.entries({ ...installers, ...other, ...agent })) {
    fn.mockReset().mockReturnValue({ status: "installed", message: `${name} done` });
  }
});

describe("installComponent", () => {
  it.each([
    ["headless-shell", "ensureHeadlessShell"],
    ["ffmpeg", "ensureFfmpeg"],
    ["chromium", "installFullChromium"],
  ] as const)("%s runs its own installer only", async (name, installer) => {
    const onProgress = vi.fn();
    expect(await installComponent(name, { onProgress })).toEqual({ ok: true, exitCode: 0, message: `${installer} done` });
    for (const [other, fn] of Object.entries(installers)) {
      expect(fn).toHaveBeenCalledTimes(other === installer ? 1 : 0);
    }
    expect(installers[installer].mock.calls[0]![0]).toMatchObject({ onProgress });
  });

  it("agent installs the natural-language component, and no browser", async () => {
    expect(await installComponent("agent")).toEqual({ ok: true, exitCode: 0, message: "installAgentComponent done" });
    for (const fn of Object.values({ ...installers, ...other })) expect(fn).not.toHaveBeenCalled();
  });

  it.each(["firefox", "webkit"])("%s installs that browser, and nothing else", async (name) => {
    const onProgress = vi.fn();
    expect(await installComponent(name, { onProgress })).toEqual({ ok: true, exitCode: 0, message: "installOtherBrowser done" });
    expect(other.installOtherBrowser.mock.calls).toEqual([[name, { onProgress }]]);
    for (const fn of Object.values({ ...installers, ...agent })) expect(fn).not.toHaveBeenCalled();
  });

  it("replaces a headless shell that cannot be run, as `pixelcheck install` does", async () => {
    await installComponent("headless-shell");
    expect(installers.ensureHeadlessShell.mock.calls[0]![0]).toMatchObject({ repair: true });
  });

  it("covers every name it lists", async () => {
    for (const name of INSTALL_COMPONENTS) expect((await installComponent(name)).ok).toBe(true);
  });

  it("succeeds when it is there already", async () => {
    installers.ensureFfmpeg.mockResolvedValue({ status: "already-present", message: "there" });
    expect(await installComponent("ffmpeg")).toEqual({ ok: true, exitCode: 0, message: "there" });
  });

  it.each(["error", "unsupported"])("fails when it was asked for and is not there afterwards (%s)", async (status) => {
    installers.ensureFfmpeg.mockResolvedValue({ status, message: "why" });
    expect(await installComponent("ffmpeg")).toEqual({ ok: false, exitCode: 1, message: "why" });
  });

  it.each(["firefoxx", "", "constructor", "__proto__"])("refuses the name %j and lists the ones there are", async (name) => {
    const r = await installComponent(name);
    expect(r).toMatchObject({ ok: false, exitCode: 2 });
    for (const known of INSTALL_COMPONENTS) expect(r.message).toContain(known);
    for (const fn of Object.values({ ...installers, ...other, ...agent })) expect(fn).not.toHaveBeenCalled();
  });
});

describe("installAll", () => {
  it("installs every browser and ffmpeg, and not the natural-language component", async () => {
    const results: string[] = [];
    await installAll({ onResult: (r) => results.push(r.message) });
    expect(installers.ensureHeadlessShell.mock.calls[0]![0]).toMatchObject({ repair: true });
    expect(installers.ensureFfmpeg).toHaveBeenCalledTimes(1);
    expect(installers.installFullChromium).toHaveBeenCalledTimes(1);
    expect(other.installOtherBrowser.mock.calls.map(([name]) => name)).toEqual(["firefox", "webkit"]);
    expect(agent.installAgentComponent).not.toHaveBeenCalled();
    expect(results).toHaveLength(5);
  });

  it("goes on after one that failed, and tells the caller of each", async () => {
    installers.ensureFfmpeg.mockResolvedValue({ status: "error", message: "no space" });
    other.installOtherBrowser.mockReturnValueOnce({ status: "unsupported", message: "no build" });
    const results: Array<[boolean, string]> = [];
    await installAll({ onResult: (r) => results.push([r.ok, r.message]) });
    expect(results).toEqual([
      [true, "ensureHeadlessShell done"],
      [false, "no space"],
      [true, "installFullChromium done"],
      [false, "no build"],
      [true, "installOtherBrowser done"],
    ]);
  });
});

describe("pixelcheck install <component>", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-cli-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function cli(...args: string[]): { status: number | null; out: string } {
    const r = spawnSync(process.execPath, ["--import", "tsx", path.resolve("src/cli.ts"), "install", ...args], {
      env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: dir, PIXELCHECK_HOME: path.join(dir, "home"), NO_COLOR: "1", FORCE_COLOR: "0" },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { status: r.status, out: r.stdout + r.stderr };
  }

  /** An ffmpeg that is there, so the command has nothing to download. */
  function plantFfmpeg(): void {
    const saved = process.env.PLAYWRIGHT_BROWSERS_PATH;
    process.env.PLAYWRIGHT_BROWSERS_PATH = dir;
    const info = resolveFfmpeg()!;
    if (saved === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = saved;
    fs.mkdirSync(info.installDir, { recursive: true });
    fs.writeFileSync(info.executablePath, "");
  }

  it("installs only what was named", () => {
    plantFfmpeg();
    const r = cli("ffmpeg");
    expect(r.out).toMatch(/\[OK\] ffmpeg already installed/);
    expect(r.out).not.toMatch(/Headless Shell/);
    expect(r.status).toBe(0);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith("chromium"))).toEqual([]);
  }, 70_000);

  it("ends with exit code 2 for a name it does not know, and downloads nothing", () => {
    const r = cli("nothing");
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/There is no component "nothing"/);
    expect(fs.readdirSync(dir).filter((n) => /^(chromium|ffmpeg)/.test(n))).toEqual([]);
  }, 70_000);

  it.each(["--headed", "--all"])("refuses a name together with %s, which would install something else", (option) => {
    const r = cli("ffmpeg", option);
    expect(r.status).toBe(2);
    expect(r.out).toContain(option);
  }, 70_000);
});
