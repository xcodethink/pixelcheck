/**
 * Installing the browser where things are not as usual: other systems, an
 * archive without the program, a Windows virus scanner that holds a folder,
 * and a tool call that is cancelled while its browser is still starting.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ rename: undefined as undefined | ((from: string, to: string) => void), body: undefined as Buffer | undefined }));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, renameSync: (from: string, to: string) => (fake.rename ?? real.renameSync)(from, to) };
});
vi.mock("node:https", async (original) => {
  const real = await original<typeof import("node:https")>();
  const get = (_url: URL, _options: unknown, callback: (res: unknown) => void) => {
    queueMicrotask(() => callback(Object.assign(Readable.from([fake.body!]), { statusCode: 200, headers: {} })));
    return new EventEmitter();
  };
  return { ...real, get, default: { ...real, get } };
});

const { _setEnsureHeadlessShellForTests, ensureHeadlessShell, installFullChromium, launchWithBrowserAutoInstall, renameFolder, resolveFfmpeg, resolveHeadlessShell } =
  await import("../src/core/browser-install.js");
const { CallCancelledError, runInCallScope } = await import("../src/core/call-scope.js");

let browsers: string;

beforeEach(() => {
  browsers = fs.mkdtempSync(path.join(os.tmpdir(), "odd-browsers-"));
  vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", browsers);
});

afterEach(() => {
  fake.rename = undefined;
  _setEnsureHeadlessShellForTests(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(browsers, { recursive: true, force: true });
});

const on = (platform: string, arch: string): void => {
  vi.stubGlobal("process", new Proxy(process, { get: (t, k) => (k === "platform" ? platform : k === "arch" ? arch : Reflect.get(t, k)) }));
};

describe("the place Playwright looks for the browser", () => {
  it.each([
    ["linux", "x64", ["chrome-headless-shell-linux64", "chrome-headless-shell"], "ffmpeg-linux"],
    ["linux", "arm64", ["chrome-headless-shell-linux-arm64", "chrome-headless-shell"], "ffmpeg-linux"],
    ["darwin", "arm64", ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"], "ffmpeg-mac"],
    ["win32", "x64", ["chrome-headless-shell-win64", "chrome-headless-shell.exe"], "ffmpeg-win64.exe"],
  ])("on %s %s is the one its own installer fills", (platform, arch, shell, ffmpeg) => {
    on(platform, arch);
    const info = resolveHeadlessShell()!;
    expect(info.executablePath).toBe(path.join(browsers, `chromium_headless_shell-${info.revision}`, ...shell));
    expect(path.basename(resolveFfmpeg()!.executablePath)).toBe(ffmpeg);
  });

  it("is used when the browser is there, on a system PixelCheck itself downloads nothing for", async () => {
    on("linux", "ppc64");
    expect(await ensureHeadlessShell()).toMatchObject({ status: "unsupported", message: expect.stringContaining("linux/ppc64") as string });
    const exe = resolveHeadlessShell()!.executablePath;
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, "");
    expect(await ensureHeadlessShell()).toMatchObject({ status: "already-present", executablePath: exe });
  });
});

describe("an archive without the browser in it", () => {
  const zip = (): Buffer | undefined => {
    const from = path.join(browsers, "from");
    fs.mkdirSync(from);
    fs.writeFileSync(path.join(from, "readme.txt"), "nothing here");
    try {
      execFileSync("zip", ["-q", "-j", path.join(from, "a.zip"), path.join(from, "readme.txt")]);
    } catch {
      return undefined;
    }
    return fs.readFileSync(path.join(from, "a.zip"));
  };

  it("is refused by the name of what is missing, and nothing looks installed after it", async (test) => {
    const archive = zip();
    if (!archive || !resolveHeadlessShell()?.platform) return test.skip();
    fake.body = archive;
    const info = resolveHeadlessShell()!;
    const { status, message } = await ensureHeadlessShell();
    expect(status).toBe("error");
    expect(message).toBe(`the headless-shell archive did not contain ${path.relative(info.installDir, info.executablePath)}`);
    expect(fs.readdirSync(browsers).filter((n) => n.startsWith("chromium"))).toEqual([]);
  });
});

describe("a folder that another program holds", () => {
  const refused = (code: string): Error => Object.assign(new Error(`${code}: rename`), { code });
  /** Fail the first `times` renames; returns how often one was tried. */
  const holds = (times: number, code = "EPERM"): (() => number) => {
    let tried = 0;
    fake.rename = () => {
      if (++tried <= times) throw refused(code);
    };
    return () => tried;
  };
  const settled = async (work: Promise<void>): Promise<unknown> => {
    const outcome = work.then(
      () => "renamed",
      (err: Error) => err.message,
    );
    await vi.runAllTimersAsync();
    return outcome;
  };

  it("is renamed on Windows once it is let go, and given up after a few seconds", async () => {
    vi.useFakeTimers();
    on("win32", "x64");
    const third = holds(2);
    expect(await settled(renameFolder("a", "b"))).toBe("renamed");
    expect(third()).toBe(3);
    const never = holds(Infinity, "EBUSY");
    const started = Date.now();
    expect(await settled(renameFolder("a", "b"))).toBe("EBUSY: rename");
    expect(never()).toBe(8);
    expect(Date.now() - started).toBe(5_600);
  });

  it("is not waited for when waiting does not help", async () => {
    vi.useFakeTimers();
    on("win32", "x64");
    const full = holds(Infinity, "ENOSPC");
    expect(await settled(renameFolder("a", "b"))).toBe("ENOSPC: rename");
    expect(full()).toBe(1);
    on("linux", "x64");
    const elsewhere = holds(Infinity, "EACCES");
    expect(await settled(renameFolder("a", "b"))).toBe("EACCES: rename");
    expect(elsewhere()).toBe(1);
  });
});

describe.skipIf(process.platform === "win32")("a call cancelled while its browser is starting", () => {
  it("kills the browser at once and says that the call was cancelled", async () => {
    const cancel = new AbortController();
    let pid = 0;
    const launch = (extraArgs: string[]): Promise<never> =>
      new Promise((_, reject) => {
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", ...extraArgs], { detached: true, stdio: "ignore" });
        pid = child.pid!;
        child.once("exit", (_code, signal) => reject(new Error(`Target closed (${signal})`)));
        child.once("spawn", () => setTimeout(() => cancel.abort("no longer needed"), 50));
      });
    const started = Date.now();
    const work = runInCallScope(cancel.signal, () => launchWithBrowserAutoInstall(launch, { headless: true }));
    await expect(work).rejects.toThrow(CallCancelledError);
    await expect(work).rejects.toThrow("no longer needed");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe("a browser that is missing and cannot be installed", () => {
  const missing = `browserType.launch: Executable doesn't exist at ${"/very/long/folder".repeat(40)}/chromium_headless_shell-1/chrome-headless-shell`;
  const failing = async (message: string): Promise<string> => {
    _setEnsureHeadlessShellForTests(async () => ({ status: "error", message }));
    return launchWithBrowserAutoInstall(() => Promise.reject(new Error(missing))).then(
      () => "launched",
      (err: Error) => err.message,
    );
  };

  it("is told in three short lines, without the advice to run another installer", async () => {
    const text = await failing(`self-heal failed: ${"no route to host ".repeat(40)}. Fallback: \`npx playwright install chromium-headless-shell\`.`);
    const lines = text.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^Install error: self-heal failed: no route to host .*…$/);
    expect(lines[2]).toMatch(/^Detail: browserType\.launch: Executable doesn't exist at .*…$/);
    for (const line of lines.slice(1)) expect(line.length).toBeLessThanOrEqual(320);
    expect(text).not.toContain("npx playwright");
  });

  it("still gives a reason when the advice was all the installer said", async () => {
    expect(await failing("Run `npx playwright install chromium-headless-shell` instead.")).toContain("\nInstall error: error\n");
  });
});

describe("the visible browser", () => {
  it("reports an installer that failed instead of claiming it is there", () => {
    vi.stubGlobal("process", new Proxy(process, { get: (t, k) => (k === "execPath" ? path.join(browsers, "no-node") : Reflect.get(t, k)) }));
    const said: string[] = [];
    const { status, message } = installFullChromium({ onProgress: (line) => said.push(line) });
    expect(status).toBe("error");
    expect(message).toMatch(/^full Chromium install failed: .*ENOENT/);
    expect(said).toHaveLength(1);
  });
});
