/**
 * Concurrent first-use installs of the browser and of ffmpeg.
 *
 * An MCP client may send several tool calls at once. On a machine without
 * the headless shell, each call used to start its own download into the
 * same temp file and unpack into the same folder; the first to finish
 * deleted the zip the others were still reading, so they failed with
 * "no working archiver found". These tests point PLAYWRIGHT_BROWSERS_PATH
 * at an empty temp folder and replace `https.get` with a fake, so nothing
 * touches the real browser cache or the network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";

const httpsGet = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ get: httpsGet, default: { get: httpsGet } }));

import {
  ensureFfmpeg,
  ensureHeadlessShell,
  ffmpegNames,
  resolveFfmpeg,
  resolveHeadlessShell,
} from "../src/core/browser-install.js";

/**
 * A fake `https.get` reply whose body arrives after `delayMs`, so calls made
 * at the same moment overlap the way real downloads do.
 */
function slowReply(status: number, body: Buffer | null, delayMs = 30) {
  return (_url: URL, cb: (res: Readable & { statusCode: number; headers: Record<string, string> }) => void) => {
    setTimeout(() => {
      const res = Readable.from(body ? [body] : []) as Readable & {
        statusCode: number;
        headers: Record<string, string>;
      };
      res.statusCode = status;
      res.headers = body ? { "content-length": String(body.length) } : {};
      cb(res);
    }, delayMs);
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

/** A zip holding `files` at their relative paths, built with the system `zip`. */
function buildZip(files: Record<string, string>): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-zip-src-"));
  try {
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    const zipPath = path.join(dir, "out.zip");
    execFileSync("zip", ["-q", "-r", zipPath, ...Object.keys(files)], { cwd: dir });
    return fs.readFileSync(zipPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Temp zips this process left behind for the given download. */
function tmpZipLeftovers(prefix: string): string[] {
  return fs
    .readdirSync(os.tmpdir())
    .filter((n) => n.startsWith(prefix) && n.endsWith(`-${process.pid}.zip`));
}

/** A pid no process has: a child that has already exited. */
function deadPid(): number {
  const out = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
  return Number(out.toString());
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

const headlessShellInstallable = (() => {
  const info = resolveHeadlessShell();
  return info !== null && info.platform !== null && info.browserVersion !== "";
})();

/** The headless-shell zip: one folder holding the executable, as CfT ships it. */
function headlessShellZip(): Buffer {
  const info = resolveHeadlessShell()!;
  const rel = path.relative(info.installDir, info.executablePath);
  return buildZip({ [rel]: "#!/bin/sh\necho headless\n" });
}

describe("ensureHeadlessShell with several callers", () => {
  it.skipIf(!headlessShellInstallable || !hasZip() || process.platform === "win32")(
    "three calls at once download once, all succeed, and leave nothing behind",
    async () => {
      httpsGet.mockImplementation(slowReply(200, headlessShellZip()));
      const results = await Promise.all([
        ensureHeadlessShell(),
        ensureHeadlessShell(),
        ensureHeadlessShell(),
      ]);
      expect(httpsGet).toHaveBeenCalledTimes(1);
      for (const heal of results) {
        expect(["installed", "already-present"]).toContain(heal.status);
      }
      const info = resolveHeadlessShell()!;
      expect(info.present).toBe(true);
      expect(fs.readdirSync(browsersDir)).toEqual([path.basename(info.installDir)]);
      expect(tmpZipLeftovers("pixelcheck-headless-shell-")).toEqual([]);
    },
  );

  it.skipIf(!headlessShellInstallable)(
    "waits while another process holds the install lock, then uses what it installed",
    async () => {
      // Any download is refused: a caller that does not wait fails.
      httpsGet.mockImplementation(slowReply(404, null));
      const info = resolveHeadlessShell()!;
      const lockPath = `${info.installDir}.lock`;
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.ppid, acquiredAt: new Date().toISOString() }),
      );
      const other = setTimeout(() => {
        fs.mkdirSync(path.dirname(info.executablePath), { recursive: true });
        fs.writeFileSync(info.executablePath, "");
        fs.unlinkSync(lockPath);
      }, 300);
      try {
        const heal = await ensureHeadlessShell();
        expect(heal.status).toBe("already-present");
        expect(httpsGet).not.toHaveBeenCalled();
      } finally {
        clearTimeout(other);
      }
    },
  );

  it.skipIf(!headlessShellInstallable || !hasZip() || process.platform === "win32")(
    "takes over a lock left by a process that has exited",
    async () => {
      httpsGet.mockImplementation(slowReply(200, headlessShellZip()));
      const info = resolveHeadlessShell()!;
      fs.writeFileSync(
        `${info.installDir}.lock`,
        JSON.stringify({ pid: deadPid(), acquiredAt: new Date().toISOString() }),
      );
      const heal = await ensureHeadlessShell();
      expect(heal.status).toBe("installed");
      expect(httpsGet).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(`${info.installDir}.lock`)).toBe(false);
    },
  );
});

describe("ensureFfmpeg with several callers", () => {
  it.skipIf(ffmpegNames().archive === null || !hasZip() || process.platform === "win32")(
    "three calls at once download once, all succeed, and leave nothing behind",
    async () => {
      const zip = buildZip({ [ffmpegNames().executable]: "#!/bin/sh\necho ffmpeg\n" });
      httpsGet.mockImplementation(slowReply(200, zip));
      const results = await Promise.all([ensureFfmpeg(), ensureFfmpeg(), ensureFfmpeg()]);
      expect(httpsGet).toHaveBeenCalledTimes(1);
      for (const heal of results) {
        expect(["installed", "already-present"]).toContain(heal.status);
      }
      const info = resolveFfmpeg()!;
      expect(info.present).toBe(true);
      expect(fs.readdirSync(browsersDir)).toEqual([`ffmpeg-${info.revision}`]);
      expect(tmpZipLeftovers("pixelcheck-ffmpeg-")).toEqual([]);
    },
  );
});
