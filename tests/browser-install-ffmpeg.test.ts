/**
 * Unit tests for the ffmpeg half of src/core/browser-install.ts.
 *
 * Playwright records video with its own ffmpeg build, downloaded separately
 * from the browsers. These tests point PLAYWRIGHT_BROWSERS_PATH at an empty
 * temp folder and replace `https.get` with a fake, so nothing touches the
 * real browser cache or the network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const httpsGet = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ get: httpsGet, default: { get: httpsGet } }));

import {
  ffmpegNames,
  resolveFfmpeg,
  ensureFfmpeg,
  NO_VIDEO_WARNING,
  noVideoWarning,
} from "../src/core/browser-install.js";
import { checkFfmpeg } from "../src/commands/doctor.js";
import { renderRunWarnings } from "../src/core/reporter.js";

/** The ffmpeg revision in the browsers.json this checkout ships. */
function shippedRevision(): string {
  const req = createRequire(import.meta.url);
  const browsersJson = path.join(path.dirname(req.resolve("playwright-core")), "browsers.json");
  const parsed = JSON.parse(fs.readFileSync(browsersJson, "utf8")) as {
    browsers: Array<{ name: string; revision: string }>;
  };
  const entry = parsed.browsers.find((b) => b.name === "ffmpeg");
  if (!entry) throw new Error("browsers.json has no ffmpeg entry");
  return entry.revision;
}

/** A fake `https.get` reply: status, headers, and an optional body. */
function reply(status: number, headers: Record<string, string>, body?: Buffer) {
  type Reply = Readable & { statusCode: number; headers: Record<string, string> };
  return (_url: URL, optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (res: Reply) => void;
    const res = Readable.from(body ? [body] : []) as Reply;
    res.statusCode = status;
    res.headers = headers;
    process.nextTick(() => cb(res));
    return new EventEmitter();
  };
}

function hasZip(): boolean {
  try {
    execFileSync("zip", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** A zip holding the given files, built with the system `zip`. */
function buildZip(files: Record<string, string>): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ffmpeg-zip-src-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), content);
    }
    const zipPath = path.join(dir, "out.zip");
    execFileSync("zip", ["-q", "-j", zipPath, ...Object.keys(files).map((n) => path.join(dir, n))]);
    return fs.readFileSync(zipPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function tmpZipLeftovers(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("pixelcheck-ffmpeg-") && n.includes(`-${process.pid}.zip`));
}

let browsersDir: string;
let savedBrowsersPath: string | undefined;

beforeEach(() => {
  savedBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  browsersDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-browsers-"));
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
  httpsGet.mockReset();
});

afterEach(() => {
  if (savedBrowsersPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
  else process.env.PLAYWRIGHT_BROWSERS_PATH = savedBrowsersPath;
  fs.rmSync(browsersDir, { recursive: true, force: true });
});

describe("ffmpegNames", () => {
  it("uses Playwright's archive and executable names per platform", () => {
    expect(ffmpegNames("darwin", "arm64")).toEqual({ archive: "ffmpeg-mac-arm64.zip", executable: "ffmpeg-mac" });
    expect(ffmpegNames("darwin", "x64")).toEqual({ archive: "ffmpeg-mac.zip", executable: "ffmpeg-mac" });
    expect(ffmpegNames("linux", "x64")).toEqual({ archive: "ffmpeg-linux.zip", executable: "ffmpeg-linux" });
    expect(ffmpegNames("linux", "arm64")).toEqual({ archive: "ffmpeg-linux-arm64.zip", executable: "ffmpeg-linux" });
    expect(ffmpegNames("win32", "x64")).toEqual({ archive: "ffmpeg-win64.zip", executable: "ffmpeg-win64.exe" });
  });

  it("has no archive where Playwright publishes no build", () => {
    expect(ffmpegNames("win32", "ia32").archive).toBeNull();
    expect(ffmpegNames("linux", "ppc64").archive).toBeNull();
    expect(ffmpegNames("freebsd" as NodeJS.Platform, "x64").archive).toBeNull();
  });
});

describe("resolveFfmpeg", () => {
  it("points at <browsers root>/ffmpeg-<revision from browsers.json>", () => {
    const info = resolveFfmpeg();
    expect(info).not.toBeNull();
    if (!info) return;
    expect(info.revision).toBe(shippedRevision());
    expect(info.installDir).toBe(path.join(browsersDir, `ffmpeg-${info.revision}`));
    expect(info.executablePath).toBe(path.join(info.installDir, ffmpegNames().executable));
    expect(info.archive).toBe(ffmpegNames().archive);
  });

  it("reports present only when the executable is on disk", () => {
    const before = resolveFfmpeg();
    expect(before?.present).toBe(false);
    if (!before) return;
    fs.mkdirSync(before.installDir, { recursive: true });
    expect(resolveFfmpeg()?.present).toBe(false);
    fs.writeFileSync(before.executablePath, "");
    expect(resolveFfmpeg()?.present).toBe(true);
  });
});

describe("ensureFfmpeg", () => {
  it("makes no request when ffmpeg is already installed", async () => {
    const info = resolveFfmpeg();
    if (!info) throw new Error("browsers.json unreadable");
    fs.mkdirSync(info.installDir, { recursive: true });
    fs.writeFileSync(info.executablePath, "");
    const heal = await ensureFfmpeg();
    expect(heal.status).toBe("already-present");
    expect(httpsGet).not.toHaveBeenCalled();
  });

  it.skipIf(ffmpegNames().archive === null)(
    "tries every Playwright mirror in order, then fails without leaving anything behind",
    async () => {
      httpsGet.mockImplementation(reply(404, {}));
      const heal = await ensureFfmpeg();
      expect(heal.status).toBe("error");
      expect(heal.message).toMatch(/HTTP 404/);
      expect(heal.message).toContain("npx playwright install ffmpeg");
      const hosts = httpsGet.mock.calls.map((c) => String(c[0]));
      const info = resolveFfmpeg()!;
      expect(hosts).toEqual([
        `https://cdn.playwright.dev/dbazure/download/playwright/builds/ffmpeg/${info.revision}/${info.archive}`,
        `https://playwright.download.prss.microsoft.com/dbazure/download/playwright/builds/ffmpeg/${info.revision}/${info.archive}`,
        `https://cdn.playwright.dev/builds/ffmpeg/${info.revision}/${info.archive}`,
      ]);
      expect(fs.readdirSync(browsersDir)).toEqual([]);
      expect(tmpZipLeftovers()).toEqual([]);
    },
  );

  it.skipIf(ffmpegNames().archive === null)(
    "never follows a redirect to a host outside the trusted list",
    async () => {
      httpsGet.mockImplementation(reply(302, { location: "https://evil.example.com/ffmpeg.zip" }));
      const heal = await ensureFfmpeg();
      expect(heal.status).toBe("error");
      expect(heal.message).toMatch(/untrusted host/i);
      const requested = httpsGet.mock.calls.map((c) => String(c[0]));
      expect(requested.some((u) => u.includes("evil.example.com"))).toBe(false);
      expect(fs.readdirSync(browsersDir)).toEqual([]);
    },
  );

  it.skipIf(ffmpegNames().archive === null)(
    "rejects a truncated download and installs nothing",
    async () => {
      const body = Buffer.from("not the whole archive");
      httpsGet.mockImplementation(reply(200, { "content-length": String(body.length + 100) }, body));
      const heal = await ensureFfmpeg();
      expect(heal.status).toBe("error");
      expect(heal.message).toMatch(/size mismatch/);
      expect(resolveFfmpeg()?.present).toBe(false);
      expect(fs.readdirSync(browsersDir)).toEqual([]);
      expect(tmpZipLeftovers()).toEqual([]);
    },
  );

  it.skipIf(ffmpegNames().archive === null || !hasZip() || process.platform === "win32")(
    "installs the executable from the archive, marked executable, with no staging folder left",
    async () => {
      const exe = ffmpegNames().executable;
      const zip = buildZip({ [exe]: "#!/bin/sh\necho ffmpeg\n", "COPYING.LGPLv2.1": "license" });
      httpsGet.mockImplementation(reply(200, { "content-length": String(zip.length) }, zip));
      const progress: string[] = [];
      const heal = await ensureFfmpeg({ onProgress: (l) => progress.push(l) });
      expect(heal.status).toBe("installed");
      const info = resolveFfmpeg()!;
      expect(info.present).toBe(true);
      expect(heal.executablePath).toBe(info.executablePath);
      expect(fs.readFileSync(info.executablePath, "utf8")).toContain("echo ffmpeg");
      expect(fs.statSync(info.executablePath).mode & 0o111).not.toBe(0);
      expect(fs.readdirSync(browsersDir)).toEqual([`ffmpeg-${info.revision}`]);
      expect(tmpZipLeftovers()).toEqual([]);
      expect(progress.some((l) => l.startsWith("Installed:"))).toBe(true);
      // A second call finds it and stays off the network.
      httpsGet.mockReset();
      expect((await ensureFfmpeg()).status).toBe("already-present");
      expect(httpsGet).not.toHaveBeenCalled();
    },
  );

  it.skipIf(ffmpegNames().archive === null || !hasZip() || process.platform === "win32")(
    "fails when the archive does not contain the executable, and creates no install folder",
    async () => {
      const zip = buildZip({ "README.txt": "wrong archive" });
      httpsGet.mockImplementation(reply(200, { "content-length": String(zip.length) }, zip));
      const heal = await ensureFfmpeg();
      expect(heal.status).toBe("error");
      expect(heal.message).toBe(`the ffmpeg archive did not contain ${ffmpegNames().executable}`);
      expect(fs.readdirSync(browsersDir)).toEqual([]);
    },
  );
});

describe("doctor: checkFfmpeg", () => {
  it("warns, with the install command, when ffmpeg is missing", () => {
    const check = checkFfmpeg();
    if (ffmpegNames().archive === null) {
      expect(check.status).toBe("warn");
      expect(check.remedy).toBeUndefined();
      return;
    }
    expect(check).toMatchObject({
      name: "ffmpeg (audit video)",
      status: "warn",
      message: "missing: audits run without video",
    });
    expect(check.remedy).toContain("pixelcheck install");
    expect(check.detail).toContain(path.join(browsersDir, "ffmpeg-"));
  });

  it("is ok once the executable exists", () => {
    const info = resolveFfmpeg()!;
    fs.mkdirSync(info.installDir, { recursive: true });
    fs.writeFileSync(info.executablePath, "");
    const check = checkFfmpeg();
    expect(check.status).toBe("ok");
    expect(check.message).toBe(`ffmpeg v${info.revision} found`);
  });
});

describe("noVideoWarning", () => {
  it("points at pixelcheck install when Playwright publishes a build for this platform", () => {
    expect(noVideoWarning({ archive: "ffmpeg-linux.zip" })).toBe(NO_VIDEO_WARNING);
  });

  it("says there is no build, and does not point at pixelcheck install, when Playwright publishes none", () => {
    const text = noVideoWarning({ archive: null }, "win32", "arm64");
    expect(text).toBe("Video was not recorded: Playwright publishes no ffmpeg build for win32/arm64.");
    expect(text).not.toContain("pixelcheck install");
  });
});

describe("renderRunWarnings", () => {
  it("renders nothing when there are no warnings", () => {
    expect(renderRunWarnings([])).toBe("");
  });

  it("renders each warning as escaped text in a status region", () => {
    const html = renderRunWarnings([NO_VIDEO_WARNING, `<img src=x onerror="boom()">`]);
    expect(html).toContain('role="status"');
    expect(html).toContain("ffmpeg is missing");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });
});

describe("ensureFfmpeg — where the archive is written", () => {
  const noArchive = ffmpegNames().archive === null;
  let tmpRoot: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    // A temporary folder of this test's own, so a download running in another
    // test file cannot be mistaken for this one.
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dl-tmp-")));
    for (const k of ["TMPDIR", "TMP", "TEMP"]) {
      saved[k] = process.env[k];
      process.env[k] = tmpRoot;
    }
  });

  afterEach(() => {
    for (const k of ["TMPDIR", "TMP", "TEMP"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it.skipIf(noArchive)("does not write into a file another account planted at a predictable name", async () => {
    const info = resolveFfmpeg()!;
    const planted = path.join(tmpRoot, `pixelcheck-ffmpeg-${info.revision}-${process.pid}.zip`);
    fs.writeFileSync(planted, "planted");
    const body = Buffer.from("downloaded");
    httpsGet.mockImplementation(reply(200, { "content-length": String(body.length) }, body));
    await ensureFfmpeg();
    expect(fs.readFileSync(planted, "utf8")).toBe("planted");
  });

  it.skipIf(noArchive)("downloads into a new folder only this user can open, and removes it", async () => {
    const seen: Array<{ name: string; mode: number }> = [];
    const body = Buffer.from("downloaded");
    const fake = reply(200, { "content-length": String(body.length) }, body);
    httpsGet.mockImplementation((...args: Parameters<typeof fake>) => {
      for (const name of fs.readdirSync(tmpRoot)) {
        seen.push({ name, mode: fs.statSync(path.join(tmpRoot, name)).mode & 0o777 });
      }
      return fake(...args);
    });
    await ensureFfmpeg();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.name).toMatch(/^pixelcheck-download-/);
    if (process.platform !== "win32") expect(seen[0]!.mode).toBe(0o700);
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });
});
