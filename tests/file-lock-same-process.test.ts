/**
 * A lock held by a caller in this same process is never taken for abandoned.
 *
 * Staleness went by the lock's age first: a holder whose timestamp was older
 * than the stale age lost its lock even while it was still inside, so a
 * second caller went in beside it. In one process that happens when the
 * holder's refresh timer runs late (a stalled event loop, a machine that
 * slept), and it is what a loaded CI runner hit. This process knows which of
 * its own callers are inside, so their locks are held whatever their age.
 * A lockfile from another process, or one with this pid that no caller here
 * holds, still goes by its age.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  FileLockTimeout,
  _setClockForTests,
  withFileLock,
  withFileLockSync,
} from "../src/core/file-lock.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dir: string;
let lockPath: string;
/** Added to the real clock, so a test can age a lock without waiting. */
let offset = 0;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-same-process-"));
  lockPath = path.join(dir, "resource.lock");
  offset = 0;
  _setClockForTests(() => Date.now() + offset);
});

afterEach(() => {
  _setClockForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

function holderOnDisk(): { pid: number; acquiredAt: string; id?: string } {
  return JSON.parse(fs.readFileSync(lockPath, "utf-8"));
}

describe("a lock held in this process", () => {
  it("keeps out a second caller after the holder's timestamp passes the stale age", async () => {
    let inside = 0;
    let most = 0;
    const enter = async (ms: number, age = 0) => {
      inside++;
      most = Math.max(most, inside);
      offset += age;
      await sleep(ms);
      inside--;
    };
    const opts = { staleAfterMs: 200, timeoutMs: 60_000, maxBackoffMs: 10 };

    // The first holder's timestamp is 10 s old while it is still inside.
    const first = withFileLock(lockPath, () => enter(150, 10_000), opts);
    await sleep(20);
    const second = withFileLock(lockPath, () => enter(5), opts);
    await Promise.all([first, second]);

    expect(most).toBe(1);
  });

  it("keeps out a synchronous caller too", async () => {
    let attempt: unknown;
    await withFileLock(lockPath, async () => {
      offset += 10_000;
      try {
        withFileLockSync(lockPath, () => "went in", { staleAfterMs: 200, timeoutMs: 100 });
      } catch (err) {
        attempt = err;
      }
    });
    expect(attempt).toBeInstanceOf(FileLockTimeout);
  });

  it("is free again once the holder is out, even when the holder threw", async () => {
    let held: ReturnType<typeof holderOnDisk> | undefined;
    await expect(
      withFileLock(lockPath, async () => {
        held = holderOnDisk();
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // The same holder's lockfile, left behind and old: nobody here holds it.
    fs.writeFileSync(lockPath, JSON.stringify({ ...held, acquiredAt: new Date(Date.now() - 60_000).toISOString() }));
    await expect(withFileLock(lockPath, async () => "in", { staleAfterMs: 1000, timeoutMs: 500 })).resolves.toBe("in");
  });
});

describe("a lockfile no caller in this process holds", () => {
  it("is reclaimed when it is older than the stale age, though its pid is this one", async () => {
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, acquiredAt: new Date(Date.now() - 60_000).toISOString(), id: "left-over" }),
    );
    await expect(withFileLock(lockPath, async () => "in", { staleAfterMs: 1000, timeoutMs: 500 })).resolves.toBe("in");
  });

  it("is waited for while it is fresh and its pid is alive, as a worker thread's would be", async () => {
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), id: "another-copy" }),
    );
    await expect(
      withFileLock(lockPath, async () => "in", { staleAfterMs: 60_000, timeoutMs: 100, maxBackoffMs: 10 }),
    ).rejects.toBeInstanceOf(FileLockTimeout);
  });
});
