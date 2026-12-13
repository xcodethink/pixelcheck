/**
 * A lock held for longer than its stale age.
 *
 * The browser install holds its lock for as long as the download takes,
 * which on a slow link can pass the stale age. A waiter then took the live
 * holder for abandoned and went in beside it, and the first holder, on its
 * way out, deleted the lock the second one now held. With `refreshMs` the
 * holder keeps its lock fresh while it runs, and a holder only ever removes
 * a lock that is still its own.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { withFileLock } from "../src/core/file-lock.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-refresh-"));
  lockPath = path.join(dir, "install.lock");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Another holder's lock, as a process that took this one over would write it. */
function otherHolder(): string {
  return JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), id: "someone-else" });
}

describe("withFileLock with refreshMs", () => {
  it("keeps a holder that runs past the stale age inside the lock alone", async () => {
    const spans: Array<[string, number, number]> = [];
    const hold = (name: string, ms: number) => async () => {
      const from = Date.now();
      await sleep(ms);
      spans.push([name, from, Date.now()]);
    };
    const opts = { staleAfterMs: 200, refreshMs: 40, timeoutMs: 5000, maxBackoffMs: 20 };

    const first = withFileLock(lockPath, hold("first", 700), opts);
    await sleep(60);
    const second = withFileLock(lockPath, hold("second", 10), opts);
    await Promise.all([first, second]);

    const [a, b] = spans.sort((x, y) => x[1] - y[1]);
    expect(a![0]).toBe("first");
    // The second caller went in only after the first came out.
    expect(b![1]).toBeGreaterThanOrEqual(a![2]);
  });

  it("does not rewrite a lock that is no longer its own", async () => {
    await withFileLock(
      lockPath,
      async () => {
        fs.writeFileSync(lockPath, otherHolder());
        await sleep(150);
        expect(JSON.parse(fs.readFileSync(lockPath, "utf-8")).id).toBe("someone-else");
      },
      { staleAfterMs: 1000, refreshMs: 30 },
    );
  });
});

describe("withFileLock release", () => {
  it("leaves a lock that another holder took over", async () => {
    await withFileLock(lockPath, async () => {
      fs.writeFileSync(lockPath, otherHolder());
    });
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, "utf-8")).id).toBe("someone-else");
  });

  it("still removes its own lock", async () => {
    await withFileLock(lockPath, async () => {
      expect(fs.existsSync(lockPath)).toBe(true);
    }, { refreshMs: 20 });
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});
