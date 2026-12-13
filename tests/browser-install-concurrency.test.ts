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

// The real lock, with each call's options recorded.
const lockOpts = vi.hoisted(() => [] as Array<{ staleAfterMs?: number; refreshMs?: number }>);
vi.mock("../src/core/file-lock.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/file-lock.js")>("../src/core/file-lock.js");
  return {
    ...actual,
    withFileLock: (...args: Parameters<typeof actual.withFileLock>) => {
      lockOpts.push(args[2] ?? {});
      return actual.withFileLock(...args);
    },
  };
});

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
  type Reply = Readable & { statusCode: number; headers: Record<string, string> };
  return (_url: URL, optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (res: Reply) => void;
    setTimeout(() => {
      const res = Readable.from(body ? [body] : []) as Reply;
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

describe("the install lock", () => {
  it.skipIf(!headlessShellInstallable)(
    "is kept fresh while the install works, well inside its stale age",
    async () => {
      lockOpts.length = 0;
      httpsGet.mockImplementation(slowReply(404, null));
      await ensureHeadlessShell();
      expect(lockOpts).toHaveLength(1);
      const { staleAfterMs, refreshMs } = lockOpts[0]!;
      expect(refreshMs).toBeGreaterThan(0);
      expect(refreshMs! * 4).toBeLessThanOrEqual(staleAfterMs!);
    },
  );
});

describe("a download that sends nothing", () => {
  it.skipIf(!headlessShellInstallable)(
    "gives up after 30 s without data, so it does not hold the install lock for good",
    async () => {
      let opts: { timeout?: number } | undefined;
      httpsGet.mockImplementation((_url: URL, o: unknown) => {
        opts = typeof o === "function" ? undefined : (o as { timeout?: number });
        const req = new EventEmitter() as EventEmitter & { destroy: (err?: Error) => void };
        req.destroy = (err?: Error) => {
          setImmediate(() => req.emit("error", err ?? new Error("destroyed")));
        };
        // What Node does once the socket has been idle for `timeout` ms.
        setTimeout(() => req.emit("timeout"), 20);
        return req;
      });
      const heal = await ensureHeadlessShell();
      expect(opts?.timeout).toBe(30_000);
      expect(heal.status).toBe("error");
      expect(heal.message).toContain("no data for 30 s");
      expect(fs.existsSync(`${resolveHeadlessShell()!.installDir}.lock`)).toBe(false);
    },
    5000,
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
