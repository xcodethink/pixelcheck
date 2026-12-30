/**
 * What doctor says about a machine that is not in order: an old Node, a
 * system PixelCheck is not tested on, a full disk, browsers in a folder the
 * environment names, and what --fix can and cannot put right.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/agent-component-loaded.js";

const fake = vi.hoisted(() => ({
  free: undefined as undefined | (() => { bavail: bigint; bsize: number }),
  noStatfs: false,
  status: 503,
  asked: [] as string[],
}));

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    get statfsSync() {
      return fake.noStatfs ? undefined : (fake.free ?? real.statfsSync);
    },
  };
});
vi.mock("node:https", async (original) => {
  const real = await original<typeof import("node:https")>();
  const get = (url: URL, _options: unknown, callback: (res: unknown) => void) => {
    fake.asked.push(url.href);
    queueMicrotask(() => callback(Object.assign(Readable.from([]), { statusCode: fake.status, headers: {} })));
    return new EventEmitter();
  };
  return { ...real, get, default: { ...real, get } };
});

const { checkBrowserProfilesInReports, renderDoctorReport, runDoctor } = await import("../src/commands/doctor.js");
const { resolveFfmpeg, resolveHeadlessShell } = await import("../src/core/browser-install.js");
type Options = NonNullable<Parameters<typeof runDoctor>[0]>;

let folder: string;
let browsers: string;
const MB = 1024 * 1024;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-odd-"));
  browsers = path.join(folder, "browsers");
  vi.stubEnv("PIXELCHECK_HOME", path.join(folder, "home"));
  vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", browsers);
  fake.free = undefined;
  fake.noStatfs = false;
  fake.status = 503;
  fake.asked = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(folder, { recursive: true, force: true });
});

/** Have the code see another system, or another version of Node. */
function on(over: { platform?: string; arch?: string; node?: string }): void {
  const real = process;
  const versions = { ...real.versions, ...(over.node ? { node: over.node } : {}) };
  vi.stubGlobal("process", new Proxy(real, { get: (t, k) => (k === "versions" ? versions : ((over as Record<PropertyKey, unknown>)[k] ?? Reflect.get(t, k))) }));
}

async function checked(name: string, options: Options = {}) {
  const report = await runDoctor({ projectDir: folder, skipNetwork: true, ...options });
  const found = report.checks.find((c) => c.name === name);
  if (!found) throw new Error(`no check named ${name}`);
  return { ...found, exitCode: report.exitCode, lines: renderDoctorReport(report) };
}

describe("the system", () => {
  it("fails on a Node that is too old, and names the version to get", async () => {
    on({ node: "22.11.0" });
    const old = await checked("Node.js version", { skipBrowser: true });
    expect(old).toMatchObject({ status: "fail", exitCode: 1, message: "v22.11.0 is below the supported floor of 22.12" });
    expect(old.lines.join("\n")).toContain("Upgrade to Node.js 22.12 or later");
    on({ node: "22.12.0" });
    expect(await checked("Node.js version", { skipBrowser: true })).toMatchObject({ status: "ok", exitCode: 0 });
  });

  it("warns on a system PixelCheck is not tested on, and goes on", async () => {
    on({ platform: "freebsd", arch: "x64" });
    expect(await checked("Platform", { skipBrowser: true })).toMatchObject({ status: "warn", exitCode: 0, message: "freebsd x64 not in tested matrix" });
  });
});

describe("the free space", () => {
  const free = (mb: number) => {
    fake.free = () => ({ bavail: BigInt(mb * 256), bsize: MB / 256 });
    return checked("Disk space", { skipBrowser: true });
  };

  it("fails under 100 MB, warns under 500 MB, and is given in MB or GB", async () => {
    const full = await free(99);
    expect(full).toMatchObject({ status: "fail", exitCode: 1 });
    expect(full.message).toMatch(/^99 MB free at .*below 100 MB minimum$/);
    expect(full.remedy).toContain("pixelcheck prune");
    expect(await free(100)).toMatchObject({ status: "warn", exitCode: 0 });
    expect(await free(499)).toMatchObject({ status: "warn" });
    expect((await free(500)).message).toMatch(/^500 MB free at /);
    expect(await free(1536)).toMatchObject({ status: "ok", message: `1.5 GB free at ${path.join(folder, "home")}` });
  });

  it("is left out, not failed, when the system does not tell it", async () => {
    fake.free = () => {
      throw new Error("ENOSYS: function not implemented");
    };
    expect(await checked("Disk space", { skipBrowser: true })).toMatchObject({ status: "skip", exitCode: 0, message: expect.stringContaining("ENOSYS") as string });
    fake.noStatfs = true;
    expect(await checked("Disk space", { skipBrowser: true })).toMatchObject({ status: "skip", exitCode: 0 });
  });
});

describe("full Chromium in the folder PLAYWRIGHT_BROWSERS_PATH names", () => {
  const chromium = () => checked("Chromium binary");

  it("is looked for there, in the newest version, and not where another setting put it", async () => {
    on({ platform: "linux", arch: "x64" });
    expect((await chromium()).detail).toBe(`Would launch from: ${path.join(browsers, "chromium", "chrome")}`);
    fs.mkdirSync(path.join(browsers, "firefox-2000"), { recursive: true });
    expect((await chromium()).status).toBe("skip");
    for (const revision of ["chromium-999", "chromium-1200"]) fs.mkdirSync(path.join(browsers, revision, "chrome-linux64"), { recursive: true });
    const exe = path.join(browsers, "chromium-1200", "chrome-linux64", "chrome");
    expect(await chromium()).toMatchObject({ status: "skip", detail: `Would launch from: ${exe}` });
    fs.writeFileSync(exe, "");
    expect(await chromium()).toMatchObject({ status: "ok", detail: `Path: ${exe}` });
  });

  it("has another name on Windows", async () => {
    fs.mkdirSync(path.join(browsers, "chromium-1200"), { recursive: true });
    on({ platform: "win32", arch: "x64" });
    expect((await chromium()).detail).toBe(`Would launch from: ${path.join(browsers, "chromium-1200", "chrome-win64", "chrome.exe")}`);
  });
});

describe("doctor --fix", () => {
  const fix = async () => {
    const said: string[] = [];
    const report = await runDoctor({ projectDir: folder, skipNetwork: true, fix: true, onFixProgress: (line) => said.push(line) });
    const of = (name: string) => report.checks.find((c) => c.name === name)!;
    return { said, exitCode: report.exitCode, shell: of("Headless-shell binary"), ffmpeg: of("ffmpeg (audit video)") };
  };

  it("says why a missing browser could not be downloaded, and still fails", async () => {
    on({ platform: "linux", arch: "x64" });
    const { said, exitCode, shell, ffmpeg } = await fix();
    expect(shell).toMatchObject({ status: "fail", message: expect.stringMatching(/^missing: .* — self-heal error$/) as string });
    expect(shell.remedy).toContain("HTTP 503");
    expect(exitCode).toBe(1);
    expect(ffmpeg).toMatchObject({ status: "warn", message: "missing: audits run without video — install error" });
    expect(said).toEqual(expect.arrayContaining(["Headless-shell missing — attempting self-heal...", "ffmpeg missing — installing it ..."]));
  });

  it("downloads nothing on a system there is no build for, and says how to go on", async () => {
    on({ platform: "freebsd", arch: "x64" });
    const { shell, ffmpeg } = await fix();
    expect(shell.message).toMatch(/self-heal unsupported$/);
    expect(shell.remedy).toContain("No known Chrome-for-Testing headless-shell build for freebsd/x64");
    expect(ffmpeg.message).toBe("no Playwright ffmpeg build for freebsd/x64: audits run without video");
    expect(ffmpeg.remedy).toBeUndefined();
    expect(fake.asked).toEqual([]);
  });

  it("is content with what another install put there in the meantime", async () => {
    // The first progress line comes after the check and before the download.
    const shell = resolveHeadlessShell()!.executablePath;
    const ffmpeg = resolveFfmpeg()!.executablePath;
    const put = (file: string): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "");
    };
    const report = await runDoctor({
      projectDir: folder,
      skipNetwork: true,
      fix: true,
      onFixProgress: (line) => put(line.startsWith("Headless") ? shell : ffmpeg),
    });
    expect(report.checks.find((c) => c.name === "Headless-shell binary")).toMatchObject({ status: "ok" });
    expect(report.checks.find((c) => c.name === "ffmpeg (audit video)")).toMatchObject({ status: "ok" });
    expect(fake.asked).toEqual([]);
  });
});

describe("browser profiles that earlier versions left in the reports", () => {
  const leave = (...parts: string[]): void => void fs.mkdirSync(path.join(folder, "reports", ...parts, "user-data"), { recursive: true });

  it("names five and counts the rest", () => {
    for (let i = 0; i < 7; i++) leave(`run-${i}`);
    const found = checkBrowserProfilesInReports(folder);
    expect(found?.message).toMatch(/^7 found: /);
    expect(found?.message).toMatch(/, and 2 more$/);
    expect(found?.message.split(path.join("reports", "")).length).toBe(6);
  });

  it("looks as deep as they were written, and no deeper", () => {
    leave("mcp", "run", "unit");
    expect(checkBrowserProfilesInReports(folder)?.message).toBe(`1 found: ${path.join("reports", "mcp", "run", "unit", "user-data")}`);
    fs.renameSync(path.join(folder, "reports", "mcp"), path.join(folder, "mcp"));
    leave("a", "b", "c", "d");
    expect(checkBrowserProfilesInReports(folder)).toBeNull();
  });
});
