/**
 * Temporary folders left by a process that was killed.
 *
 * A killed process deletes nothing, so its folders stayed for good: a
 * browser profile with the cookies of the sites visited, a half-finished
 * download, a benchmark's output, and the two folders Playwright makes for
 * every browser. Each folder now holds a record of its owner, and the next
 * start deletes those whose owner is gone, and only those.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { identityOf, ownIdentity } from "../src/core/process-identity.js";
import {
  createOwnedTempDir,
  markBrowserTempDirs,
  sweepAbandonedTempDirs,
  TEMP_DIR_PREFIXES,
} from "../src/core/temp-dir.js";

const POSIX = process.platform !== "win32";
const OWNER_FILE = ".pixelcheck-owner.json";

let parent: string;
let gonePid: number;
const children: ChildProcess[] = [];

beforeEach(() => {
  parent = fs.mkdtempSync(path.join(os.tmpdir(), "temp-dir-test-"));
  gonePid = spawnSync(process.execPath, ["-e", ""]).pid;
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  fs.rmSync(parent, { recursive: true, force: true });
});

/** A folder as a process that has since been killed left it. */
function abandoned(prefix: string, owner: object = { ...ownIdentity(), pid: gonePid }): string {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  fs.writeFileSync(path.join(dir, OWNER_FILE), JSON.stringify(owner));
  fs.mkdirSync(path.join(dir, "Default"));
  fs.writeFileSync(path.join(dir, "Default", "Cookies"), "session=1");
  return dir;
}

describe("createOwnedTempDir", () => {
  it("makes a new folder only this user can open, with a record of this process", () => {
    const a = createOwnedTempDir("pixelcheck-profile-", parent);
    const b = createOwnedTempDir("pixelcheck-profile-", parent);
    expect(a).not.toBe(b);
    expect(path.dirname(a)).toBe(parent);
    expect(path.basename(a)).toMatch(/^pixelcheck-profile-.+/);
    if (POSIX) expect(fs.statSync(a).mode & 0o777).toBe(0o700);
    expect(JSON.parse(fs.readFileSync(path.join(a, OWNER_FILE), "utf-8"))).toEqual(ownIdentity());
  });

  it("makes it in the system's temporary folder by default", () => {
    const dir = createOwnedTempDir("pixelcheck-download-");
    try {
      expect(path.dirname(dir)).toBe(os.tmpdir());
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sweepAbandonedTempDirs", () => {
  it("deletes every kind of folder whose owner is gone", async () => {
    expect(TEMP_DIR_PREFIXES.length).toBeGreaterThanOrEqual(5);
    const dirs = TEMP_DIR_PREFIXES.map((p) => abandoned(p));
    const { removed } = await sweepAbandonedTempDirs([parent]);
    expect(removed.sort()).toEqual(dirs.sort());
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("leaves a folder whose owner is this process", async () => {
    const dir = createOwnedTempDir("pixelcheck-profile-", parent);
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([]);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it("leaves a folder whose owner is another running process", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(child);
    const dir = abandoned("pixelcheck-profile-", await identityOf(child.pid!));
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([]);
    expect(fs.existsSync(path.join(dir, "Default", "Cookies"))).toBe(true);
  });

  it("leaves a folder without a record, and one whose record makes no sense", async () => {
    const bare = fs.mkdtempSync(path.join(parent, "playwright_chromiumdev_profile-"));
    const damaged = abandoned("pixelcheck-profile-");
    fs.writeFileSync(path.join(damaged, OWNER_FILE), "{ not json");
    const empty = abandoned("pixelcheck-download-", {});
    const { removed } = await sweepAbandonedTempDirs([parent]);
    expect(removed).toEqual([]);
    for (const dir of [bare, damaged, empty]) expect(fs.existsSync(dir)).toBe(true);
  });

  it("leaves a folder it does not know the name of, whatever its record says", async () => {
    const other = abandoned("someone-elses-");
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([]);
    expect(fs.existsSync(other)).toBe(true);
  });

  it.skipIf(!POSIX)("does not follow a link", async () => {
    const target = abandoned("kept-target-");
    fs.symlinkSync(target, path.join(parent, "pixelcheck-profile-link"));
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([]);
    expect(fs.existsSync(path.join(target, "Default", "Cookies"))).toBe(true);
  });

  it.skipIf(!POSIX).each([
    "pixelcheck-profile-",
    "playwright_firefoxdev_profile-",
    "playwright_webkitdev_profile-",
    "pixelcheck-home-",
  ])("leaves a browser's own folder that a running process still names, and says so: %s", async (prefix) => {
    // A browser outlives its killed owner for a moment, and would write its
    // profile again after it was deleted.
    const dir = abandoned(prefix);
    const browser = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", `user-data-dir=${dir}`], {
      stdio: "ignore",
    });
    children.push(browser);
    await new Promise((r) => browser.once("spawn", r));
    expect(await sweepAbandonedTempDirs([parent])).toEqual({ removed: [], inUse: [dir] });
    expect(fs.existsSync(dir)).toBe(true);

    const ended = new Promise((r) => browser.once("exit", r));
    browser.kill("SIGKILL");
    await ended;
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([dir]);
  });

  it("does nothing for a folder that is not there", async () => {
    expect(await sweepAbandonedTempDirs([path.join(parent, "missing")])).toEqual({ removed: [], inUse: [] });
  });
});

describe("a deletion that is cut short", () => {
  // The process that deletes is one that can be killed too, and the owner
  // record is one of the files it deletes.
  it("leaves no moment at which a folder is there under its name and its record is not", async () => {
    const dirs = Array.from({ length: 20 }, () => abandoned("playwright-artifacts-"));
    const withoutRecord = new Set<string>();
    let done = false;
    const sweep = sweepAbandonedTempDirs([parent]).finally(() => (done = true));
    while (!done) {
      for (const name of fs.readdirSync(parent)) {
        const dir = path.join(parent, name);
        if (name.startsWith("playwright-") && !fs.existsSync(path.join(dir, OWNER_FILE)) && fs.existsSync(dir)) withoutRecord.add(name);
      }
      await new Promise((turn) => setImmediate(turn));
    }
    expect((await sweep).removed.sort()).toEqual(dirs.sort());
    expect([...withoutRecord]).toEqual([]);
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("empties a folder that cannot be renamed yet, and then renames it", async () => {
    // As on Windows: no renaming while a file in the folder is open.
    const dir = abandoned("playwright-artifacts-");
    const rename = fs.promises.rename.bind(fs.promises);
    const heldWith: string[][] = [];
    vi.spyOn(fs.promises, "rename").mockImplementation(async (from, to) => {
      const held = fs.readdirSync(from);
      heldWith.push(held);
      if (held.length > 1) throw Object.assign(new Error("a file in it is open"), { code: "EPERM" });
      return rename(from, to);
    });
    try {
      expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([dir]);
    } finally {
      vi.mocked(fs.promises.rename).mockRestore();
    }
    expect(heldWith.at(-1)).toEqual([OWNER_FILE]);
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it.skipIf(!POSIX || process.getuid?.() === 0)("keeps the record of a folder that can be neither renamed nor emptied", async () => {
    const dir = abandoned("pixelcheck-session-");
    fs.writeFileSync(path.join(parent, `pixelcheck-deleting-${path.basename(dir)}`), "in the way");
    fs.chmodSync(path.join(dir, "Default"), 0o500);
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([]);
    expect(fs.existsSync(path.join(dir, OWNER_FILE))).toBe(true);
    fs.chmodSync(path.join(dir, "Default"), 0o700);
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([dir]);
  });

  it("gives a folder that does not go its record back", async () => {
    const dir = abandoned("pixelcheck-session-");
    const remove = fs.promises.rm.bind(fs.promises);
    vi.spyOn(fs.promises, "rename").mockRejectedValue(Object.assign(new Error("in use"), { code: "EPERM" }));
    vi.spyOn(fs.promises, "rm").mockImplementation(async (what, options) => {
      if (what !== dir) return remove(what, options);
      fs.rmSync(path.join(dir, OWNER_FILE));
      throw Object.assign(new Error("in use"), { code: "EBUSY" });
    });
    try {
      expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([]);
    } finally {
      vi.mocked(fs.promises.rename).mockRestore();
      vi.mocked(fs.promises.rm).mockRestore();
    }
    expect(fs.readdirSync(dir)).toEqual([OWNER_FILE]);
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([dir]);
  });

  it("is taken up again by the next one, with or without the record", async () => {
    const withRecord = path.join(parent, "pixelcheck-deleting-pixelcheck-session-a");
    fs.renameSync(abandoned("pixelcheck-session-"), withRecord);
    const empty = path.join(parent, "pixelcheck-deleting-playwright-artifacts-b");
    fs.mkdirSync(empty);
    expect((await sweepAbandonedTempDirs([parent])).removed.sort()).toEqual([withRecord, empty].sort());
    expect(fs.readdirSync(parent)).toEqual([]);
  });

  it("does not take a file or a link of that name for such a folder", async () => {
    const file = path.join(parent, "pixelcheck-deleting-file");
    fs.writeFileSync(file, "");
    const target = abandoned("kept-target-");
    if (POSIX) fs.symlinkSync(target, path.join(parent, "pixelcheck-deleting-link"));
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(path.join(target, "Default", "Cookies"))).toBe(true);
  });

  it("deletes a folder that cannot be renamed where it is", async () => {
    const dir = abandoned("pixelcheck-session-");
    fs.writeFileSync(path.join(parent, `pixelcheck-deleting-${path.basename(dir)}`), "in the way");
    expect((await sweepAbandonedTempDirs([parent])).removed).toEqual([dir]);
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe("making the first folder", () => {
  it("also deletes the abandoned ones next to it", async () => {
    const left = abandoned(".benchmark-tmp-");
    const mine = createOwnedTempDir(".benchmark-tmp-", parent);
    await expect.poll(() => fs.existsSync(left), { timeout: 5_000 }).toBe(false);
    expect(fs.existsSync(mine)).toBe(true);
  });
});

describe("markBrowserTempDirs", () => {
  /** The part of a launched Playwright browser that names its folders. */
  function browserWith(impl: object): object {
    return { _connection: { toImpl: () => impl } };
  }

  it("records this process as the owner of the folders Playwright made", async () => {
    const profile = fs.mkdtempSync(path.join(parent, "playwright_chromiumdev_profile-"));
    const artifacts = fs.mkdtempSync(path.join(parent, "playwright-artifacts-"));
    markBrowserTempDirs(browserWith({ _userDataDirForTest: profile, options: { artifactsDir: artifacts } }));
    for (const dir of [profile, artifacts]) {
      expect(JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf-8"))).toEqual(ownIdentity());
    }
  });

  it("does so for a browser with its own profile folder, and writes nothing into that folder", () => {
    const own = fs.mkdtempSync(path.join(parent, "someones-profile-"));
    const artifacts = fs.mkdtempSync(path.join(parent, "playwright-artifacts-"));
    markBrowserTempDirs(browserWith({ _browser: { _userDataDirForTest: own, options: { artifactsDir: artifacts } } }));
    expect(fs.readdirSync(own)).toEqual([]);
    expect(fs.existsSync(path.join(artifacts, OWNER_FILE))).toBe(true);
  });

  it("ignores anything else a launch may return", () => {
    for (const launched of [null, undefined, 1, {}, { _connection: {} }, browserWith({}), { _connection: { toImpl: () => { throw new Error("no"); } } }]) {
      expect(() => markBrowserTempDirs(launched)).not.toThrow();
    }
  });
});
