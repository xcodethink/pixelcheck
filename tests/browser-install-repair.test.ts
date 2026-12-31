/**
 * An install of the headless shell that stopped part-way, and its repair.
 *
 * The archive used to be unpacked straight into the install folder, and
 * "installed" meant only that the executable existed. An unpack cut short
 * (a full disk, a crash) left an executable that exists but cannot be run,
 * and `pixelcheck install` and `doctor --fix` then saw it and did nothing.
 * The archive is now unpacked next to the install folder and renamed into
 * place, and those two repair an executable that cannot be run.
 *
 * As in browser-install-concurrency.test.ts, PLAYWRIGHT_BROWSERS_PATH points
 * at an empty temp folder and `https.get` is replaced with a fake, so
 * nothing touches the real browser cache or the network.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import "./helpers/agent-component-loaded.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";

const httpsGet = vi.hoisted(() => vi.fn());
vi.mock("node:https", () => ({ get: httpsGet, default: { get: httpsGet } }));
// Passes through; one test makes a rename fail, another an executable that
// is gone by the time it is started.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = vi.fn(actual.renameSync);
  const existsSync = vi.fn(actual.existsSync);
  return { ...actual, renameSync, existsSync, default: { ...actual, renameSync, existsSync } };
});

import {
  ensureHeadlessShell,
  resolveHeadlessShell,
  unrunnableExecutableReason,
} from "../src/core/browser-install.js";
import { runDoctor } from "../src/commands/doctor.js";

/** A fake `https.get` reply: `body` with status 200, or 404 without one. */
function reply(body: Buffer | null) {
  type Reply = Readable & { statusCode: number; headers: Record<string, string> };
  return (_url: URL, optsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optsOrCb === "function" ? optsOrCb : maybeCb) as (res: Reply) => void;
    setTimeout(() => {
      const res = Readable.from(body ? [body] : []) as Reply;
      res.statusCode = body ? 200 : 404;
      res.headers = body ? { "content-length": String(body.length) } : {};
      cb(res);
    }, 5);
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

/** A zip of `files` (stored, not compressed), entries in the order given. */
function buildZip(files: Array<[string, string]>): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "repair-zip-src-"));
  try {
    for (const [name, content] of files) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    const zipPath = path.join(dir, "out.zip");
    execFileSync("zip", ["-q", "-0", zipPath, ...files.map(([name]) => name)], { cwd: dir });
    return fs.readFileSync(zipPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const NEW_EXE = "#!/bin/sh\necho new\n";

/** The headless-shell zip as CfT ships it: one folder holding the executable. */
function headlessShellZip(): Buffer {
  const info = resolveHeadlessShell()!;
  return buildZip([[path.relative(info.installDir, info.executablePath), NEW_EXE]]);
}

/**
 * The same zip with a second file whose stored bytes are damaged: the
 * archiver writes the executable, then stops with an error on the second
 * file, as an unpack does when the disk fills up.
 */
function zipThatFailsAfterTheExecutable(): Buffer {
  const info = resolveHeadlessShell()!;
  const folder = path.dirname(path.relative(info.installDir, info.executablePath));
  const zip = buildZip([
    [path.relative(info.installDir, info.executablePath), NEW_EXE],
    [path.join(folder, "resources.pak"), "A".repeat(3000)],
  ]);
  const at = zip.indexOf(Buffer.from("A".repeat(100)));
  zip[at + 50] = 0x42;
  return zip;
}

/** Put an executable with `content` and `mode` where the install keeps it. */
function placeExecutable(content: string | Buffer, mode: number): string {
  const info = resolveHeadlessShell()!;
  fs.mkdirSync(path.dirname(info.executablePath), { recursive: true });
  fs.writeFileSync(info.executablePath, content);
  fs.chmodSync(info.executablePath, mode);
  return info.executablePath;
}

/** The start of this machine's node program: a program cut short. */
function cutShortProgram(): Buffer {
  const fd = fs.openSync(process.execPath, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    fs.readSync(fd, buf, 0, buf.length, 0);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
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

const unix = process.platform !== "win32";
const installable = (() => {
  const info = resolveHeadlessShell();
  return info !== null && info.platform !== null && info.browserVersion !== "" && hasZip() && unix;
})();

describe("unrunnableExecutableReason", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "unrunnable-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = (name: string, content: string | Buffer, mode: number): string => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, content);
    fs.chmodSync(p, mode);
    return p;
  };

  it.skipIf(!unix)("names a file that has no permission to run", async () => {
    expect(await unrunnableExecutableReason(file("exe", NEW_EXE, 0o644))).toBe("EACCES");
  });

  it.runIf(process.platform === "darwin")("names a program cut short (macOS)", async () => {
    expect(await unrunnableExecutableReason(file("exe", cutShortProgram(), 0o755))).toBe(
      "Unknown system error -88",
    );
  });

  it.runIf(process.platform === "darwin")("names a file that is not a program (macOS)", async () => {
    expect(await unrunnableExecutableReason(file("exe", Buffer.alloc(4096, 7), 0o755))).toBe("ENOEXEC");
  });

  it.skipIf(!unix)("is null for a program that starts", async () => {
    expect(await unrunnableExecutableReason(file("exe", "#!/bin/sh\nexit 0\n", 0o755))).toBeNull();
  });

  it.skipIf(!unix)("is null for a program that starts and then crashes", async () => {
    expect(await unrunnableExecutableReason(file("exe", "#!/bin/sh\nkill -SEGV $$\n", 0o755))).toBeNull();
  });

  it("names a file that is not there", async () => {
    expect(await unrunnableExecutableReason(path.join(dir, "nothing"))).toBe("ENOENT");
  });

  it.skipIf(!unix)("is null for a script whose interpreter is not there", async () => {
    const script = file("exe", `#!${path.join(dir, "no-such-shell")}\nexit 0\n`, 0o755);
    expect(await unrunnableExecutableReason(script)).toBeNull();
  });
});

describe("unpacking the headless shell", () => {
  it.skipIf(!installable)(
    "an unpack that stops part-way leaves no executable that looks installed",
    async () => {
      const info = resolveHeadlessShell()!;
      httpsGet.mockImplementation(reply(zipThatFailsAfterTheExecutable()));
      const failed = await ensureHeadlessShell();
      expect(failed.status).toBe("error");
      expect(fs.existsSync(info.executablePath)).toBe(false);
      // Nothing half-unpacked is left beside it either.
      expect(fs.readdirSync(browsersDir)).toEqual([]);

      // So the next install downloads it again instead of finding it "installed".
      httpsGet.mockImplementation(reply(headlessShellZip()));
      const next = await ensureHeadlessShell();
      expect(next.status).toBe("installed");
      expect(fs.readFileSync(info.executablePath, "utf8")).toBe(NEW_EXE);
      expect(httpsGet).toHaveBeenCalledTimes(2);
    },
  );

  it.skipIf(!installable)(
    "replaces a folder that holds no executable, leaving only the new install",
    async () => {
      const info = resolveHeadlessShell()!;
      fs.mkdirSync(info.installDir, { recursive: true });
      fs.writeFileSync(path.join(info.installDir, "left-from-before"), "x");
      httpsGet.mockImplementation(reply(headlessShellZip()));
      const heal = await ensureHeadlessShell();
      expect(heal.status).toBe("installed");
      expect(fs.readFileSync(info.executablePath, "utf8")).toBe(NEW_EXE);
      expect(fs.existsSync(path.join(info.installDir, "left-from-before"))).toBe(false);
      expect(fs.readdirSync(browsersDir)).toEqual([path.basename(info.installDir)]);
    },
  );
});

describe("repairing an executable that cannot be run", () => {
  it.skipIf(!installable)(
    "installs again over an executable with no permission to run",
    async () => {
      const info = resolveHeadlessShell()!;
      placeExecutable("old, cut short", 0o644);
      fs.writeFileSync(path.join(path.dirname(info.executablePath), "resources.pak"), "old");
      httpsGet.mockImplementation(reply(headlessShellZip()));
      const lines: string[] = [];
      const heal = await ensureHeadlessShell({ repair: true, onProgress: (l) => lines.push(l) });
      expect(heal.status).toBe("installed");
      expect(httpsGet).toHaveBeenCalledTimes(1);
      expect(lines[0]).toBe(
        "The installed Chrome Headless Shell cannot be run (EACCES); installing it again ...",
      );
      expect(fs.readFileSync(info.executablePath, "utf8")).toBe(NEW_EXE);
      expect(fs.statSync(info.executablePath).mode & 0o111).not.toBe(0);
      // The old folder is gone, files and all, and nothing is left beside the new one.
      expect(fs.existsSync(path.join(path.dirname(info.executablePath), "resources.pak"))).toBe(false);
      expect(fs.readdirSync(browsersDir)).toEqual([path.basename(info.installDir)]);
    },
  );

  it.runIf(installable && process.platform === "darwin")(
    "installs again over a program cut short (macOS: spawn error -88)",
    async () => {
      const info = resolveHeadlessShell()!;
      placeExecutable(cutShortProgram(), 0o755);
      httpsGet.mockImplementation(reply(headlessShellZip()));
      const heal = await ensureHeadlessShell({ repair: true });
      expect(heal.status).toBe("installed");
      expect(fs.readFileSync(info.executablePath, "utf8")).toBe(NEW_EXE);
    },
  );

  it.skipIf(!installable)(
    "puts the old folder back when the new one cannot be renamed into place",
    async () => {
      const info = resolveHeadlessShell()!;
      const exe = placeExecutable("old, cut short", 0o644);
      httpsGet.mockImplementation(reply(headlessShellZip()));
      const rename = vi.mocked(fs.renameSync);
      const realRename = rename.getMockImplementation()!;
      rename.mockImplementation((from, to) => {
        if (String(from).includes(".partial-") && to === info.installDir) {
          throw Object.assign(new Error("EXDEV: cross-device link not permitted, rename"), { code: "EXDEV" });
        }
        return realRename(from, to);
      });
      try {
        const heal = await ensureHeadlessShell({ repair: true });
        expect(heal.status).toBe("error");
        expect(heal.message).toMatch(/EXDEV/);
      } finally {
        rename.mockImplementation(realRename);
      }
      // The folder that was there is back as it was, and nothing is left beside it.
      expect(fs.readFileSync(exe, "utf8")).toBe("old, cut short");
      expect(fs.readdirSync(browsersDir)).toEqual([path.basename(info.installDir)]);
    },
  );

  it.skipIf(!installable)(
    "installs when the executable is gone by the time it is started (another repair moved it aside)",
    async () => {
      const info = resolveHeadlessShell()!;
      httpsGet.mockImplementation(reply(headlessShellZip()));
      // Seen when the install is looked up, gone when it is started.
      const exists = vi.mocked(fs.existsSync);
      const realExists = exists.getMockImplementation()!;
      let seen = false;
      exists.mockImplementation((p) => {
        if (!seen && p === info.executablePath) {
          seen = true;
          return true;
        }
        return realExists(p);
      });
      try {
        const heal = await ensureHeadlessShell({ repair: true });
        expect(heal.status).toBe("installed");
      } finally {
        exists.mockImplementation(realExists);
      }
      expect(httpsGet).toHaveBeenCalledTimes(1);
      expect(fs.readFileSync(info.executablePath, "utf8")).toBe(NEW_EXE);
    },
  );

  it.skipIf(!installable)("leaves an executable that starts alone, and downloads nothing", async () => {
    const exe = placeExecutable("#!/bin/sh\nexit 0\n", 0o755);
    const heal = await ensureHeadlessShell({ repair: true });
    expect(heal.status).toBe("already-present");
    expect(httpsGet).not.toHaveBeenCalled();
    expect(fs.readFileSync(exe, "utf8")).toBe("#!/bin/sh\nexit 0\n");
  });

  it.skipIf(!installable)("leaves an executable that crashes after it starts alone", async () => {
    placeExecutable("#!/bin/sh\nkill -SEGV $$\n", 0o755);
    const heal = await ensureHeadlessShell({ repair: true });
    expect(heal.status).toBe("already-present");
    expect(httpsGet).not.toHaveBeenCalled();
  });

  it.skipIf(!installable)("does not look at an executable that is there without repair (the install on launch)", async () => {
    placeExecutable("old, cut short", 0o644);
    const heal = await ensureHeadlessShell();
    expect(heal.status).toBe("already-present");
    expect(httpsGet).not.toHaveBeenCalled();
  });
});

describe("doctor with fix", () => {
  let projectDir: string;
  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-repair-"));
    const zip = headlessShellZip();
    // Only the headless shell is served; ffmpeg's mirrors answer 404.
    httpsGet.mockImplementation((url: URL, ...rest: unknown[]) =>
      reply(String(url).includes("/cft/") ? zip : null)(url, ...(rest as [unknown, unknown])),
    );
  });
  afterEach(() => {
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const headlessCalls = () => httpsGet.mock.calls.filter(([url]) => String(url).includes("/cft/")).length;

  it.skipIf(!installable)("installs again a headless shell that is found but cannot be run", async () => {
    const info = resolveHeadlessShell()!;
    placeExecutable("old, cut short", 0o644);
    const lines: string[] = [];
    const report = await runDoctor({ projectDir, skipNetwork: true, fix: true, onFixProgress: (l) => lines.push(l) });
    const check = report.checks.find((c) => c.name === "Headless-shell binary")!;
    expect(check.status).toBe("ok");
    expect(headlessCalls()).toBe(1);
    expect(lines).toContain("The installed Chrome Headless Shell cannot be run (EACCES); installing it again ...");
    expect(fs.readFileSync(info.executablePath, "utf8")).toBe(NEW_EXE);
  });

  it.skipIf(!installable)("downloads nothing for a headless shell that starts", async () => {
    placeExecutable("#!/bin/sh\nexit 0\n", 0o755);
    const report = await runDoctor({ projectDir, skipNetwork: true, fix: true });
    expect(report.checks.find((c) => c.name === "Headless-shell binary")!.status).toBe("ok");
    expect(headlessCalls()).toBe(0);
  });

  it.skipIf(!installable)("without fix, replaces nothing", async () => {
    placeExecutable("old, cut short", 0o644);
    await runDoctor({ projectDir, skipNetwork: true });
    expect(httpsGet).not.toHaveBeenCalled();
    expect(fs.readFileSync(resolveHeadlessShell()!.executablePath, "utf8")).toBe("old, cut short");
  });
});
