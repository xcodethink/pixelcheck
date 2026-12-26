/**
 * Taking a lockfile away is a read followed by a delete, and another process
 * can act between the two.
 *
 * Two waiters that both read an abandoned lock could both remove it: the
 * first removed it and took the lock, and the second, still acting on what
 * it had read, removed the first one's new lock. A third caller then went in
 * beside the first, and one of their updates was lost. A holder that was
 * slow to release, and one that refreshed its lock late, had the same gap.
 *
 * The gap sits inside one synchronous call, so it is opened here: just
 * before the delete (or the replacing rename) reaches the disk, another
 * process runs through its own takeover, using the module's own code.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import * as path from "node:path";

const gap: { target: string; op: "unlink" | "rename"; run: (() => void) | null } = {
  target: "",
  op: "unlink",
  run: null,
};

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const enter = (op: "unlink" | "rename", target: unknown): void => {
    if (!gap.run || gap.op !== op || target !== gap.target) return;
    const run = gap.run;
    gap.run = null;
    run();
  };
  const unlinkSync = ((file: unknown) => {
    enter("unlink", file);
    return (real.unlinkSync as (f: unknown) => void)(file);
  }) as typeof real.unlinkSync;
  const renameSync = ((from: unknown, to: unknown) => {
    enter("rename", to);
    return (real.renameSync as (a: unknown, b: unknown) => void)(from, to);
  }) as typeof real.renameSync;
  return { ...real, unlinkSync, renameSync, default: { ...real, unlinkSync, renameSync } };
});

const fs = await import("node:fs");
const { withFileLock, _reclaimIfUnchangedForTests } = await import("../src/core/file-lock.js");

interface Holder {
  pid: number;
  acquiredAt: string;
  id?: string;
}

const ABANDONED: Holder = { pid: 999_999_999, acquiredAt: new Date(0).toISOString(), id: "abandoned" };
const NEWCOMER = "newcomer";

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-removal-"));
  lockPath = path.join(dir, "resource.lock");
  gap.target = lockPath;
});

afterEach(() => {
  gap.run = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

function onDisk(): Holder | null {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf-8")) as Holder;
  } catch {
    return null;
  }
}

/**
 * What another process does when it finds `stale` abandoned: remove it with
 * the module's own code, then link a lockfile of its own. Returns whether it
 * got the lock.
 */
function takeOver(stale: Holder): boolean {
  _reclaimIfUnchangedForTests(lockPath, stale);
  const mine = `${lockPath}.newcomer`;
  fs.writeFileSync(mine, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), id: NEWCOMER }));
  try {
    fs.linkSync(mine, lockPath);
    return true;
  } catch {
    return false;
  }
}

describe("a lockfile another process may take over at the same moment", () => {
  it("is removed as abandoned by one waiter only", () => {
    fs.writeFileSync(lockPath, JSON.stringify(ABANDONED));
    let tookOver: boolean | undefined;
    gap.op = "unlink";
    gap.run = () => {
      tookOver = takeOver(ABANDONED);
    };

    _reclaimIfUnchangedForTests(lockPath, ABANDONED);

    expect(tookOver).toBeDefined();
    // Either the other waiter could not get in, or its lock is still there.
    if (tookOver) expect(onDisk()?.id).toBe(NEWCOMER);
    else expect(onDisk()).toBeNull();
  });

  it("is not removed by the holder it was just taken from", async () => {
    let tookOver: boolean | undefined;
    await withFileLock(lockPath, () => {
      const ours = onDisk()!;
      gap.op = "unlink";
      gap.run = () => {
        tookOver = takeOver(ours);
      };
    });

    expect(tookOver).toBeDefined();
    if (tookOver) expect(onDisk()?.id).toBe(NEWCOMER);
    else expect(onDisk()).toBeNull();
  });

  it("is not overwritten by the late refresh of the holder it was taken from", async () => {
    let tookOver: boolean | undefined;
    await withFileLock(
      lockPath,
      async () => {
        const ours = onDisk()!;
        gap.op = "rename";
        gap.run = () => {
          tookOver = takeOver(ours);
        };
        await vi.waitFor(() => expect(tookOver).toBeDefined(), 2_000);
        if (tookOver) expect(onDisk()?.id).toBe(NEWCOMER);
        else expect(onDisk()?.id).toBe(ours.id);
      },
      { refreshMs: 10 },
    );
  });
});

describe("the marker a waiter holds while it removes a lockfile", () => {
  it("is gone afterwards", async () => {
    fs.writeFileSync(lockPath, JSON.stringify(ABANDONED));
    await withFileLock(lockPath, () => undefined);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("does not block anyone for long when its process was killed while holding it", async () => {
    fs.writeFileSync(lockPath, JSON.stringify(ABANDONED));
    const marker = `${lockPath}.removing`;
    fs.mkdirSync(marker);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(marker, old, old);

    await expect(withFileLock(lockPath, () => "in", { timeoutMs: 1_000 })).resolves.toBe("in");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("keeps the others waiting while its process may still be at work", async () => {
    fs.writeFileSync(lockPath, JSON.stringify(ABANDONED));
    fs.mkdirSync(`${lockPath}.removing`);
    await expect(
      withFileLock(lockPath, () => "in", { timeoutMs: 100, maxBackoffMs: 10 }),
    ).rejects.toThrow(/Timed out/);
    expect(onDisk()?.id).toBe("abandoned");
  });
});
