/**
 * Cross-process advisory file lock.
 *
 * Why: several state files in this project are read-modify-write
 * (cost-ledger.json, future shared JSON caches). Atomic temp+rename
 * protects against torn writes on a single update, but does NOT
 * prevent two processes from each loading the file, mutating
 * different keys, and then last-write-wins-ing one update away.
 *
 * What this gives you: a sleep-poll lockfile that holds for the
 * duration of a critical section, with stale-lock self-healing in
 * case the previous owner crashed.
 *
 *     await withFileLock("/path/to/resource.json.lock", async () => {
 *       const data = readJson(path);
 *       data.foo += 1;
 *       writeJsonAtomic(path, data);
 *     });
 *
 * Mechanics:
 *
 *  - Acquire: open `<lockfile>` with O_EXCL|O_CREAT|O_WRONLY. If it
 *    exists, read its contents (pid + iso timestamp). If the pid is
 *    not alive OR the timestamp is older than `staleAfterMs`, treat
 *    the lock as abandoned and unlink it, then retry once. A lock held
 *    by a caller in this same process is never abandoned, however old
 *    its timestamp: this process knows that caller is still inside. For
 *    another process the age is what decides, since a live pid may be a
 *    new process that reused a crashed holder's pid.
 *
 *  - Wait: if the lock is held by a live process, sleep with
 *    exponential backoff up to `timeoutMs`. Throw on timeout.
 *
 *  - Hold: with `refreshMs`, rewrite the lockfile's timestamp that often
 *    while `fn` runs, so a holder that runs longer than `staleAfterMs` is
 *    not taken for abandoned.
 *
 *  - Release: unlink the lockfile in finally, if it is still ours. A lock
 *    another caller took over as stale is theirs now and is left alone.
 *
 * No external deps. Pure Node fs + setTimeout.
 *
 * Test seam: `_clockForTests` lets unit tests fast-forward the
 * staleness check without sleeping.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface FileLockOptions {
  /** Total time we'll wait to acquire the lock. Default: 5000 ms. */
  timeoutMs?: number;
  /** Max backoff between attempts. Default: 100 ms. */
  maxBackoffMs?: number;
  /** Lock is considered abandoned if older than this. Default: 30000 ms. */
  staleAfterMs?: number;
  /**
   * While `fn` runs, rewrite the lock's timestamp this often, so a holder
   * that runs longer than `staleAfterMs` keeps its lock. Off by default; set
   * it well below `staleAfterMs` when `fn` may run that long.
   */
  refreshMs?: number;
}

export class FileLockTimeout extends Error {
  constructor(lockPath: string, waitedMs: number, holder?: LockHolder) {
    const who = holder
      ? `held by pid ${holder.pid} since ${holder.acquiredAt}`
      : "no contents";
    super(
      `Timed out after ${waitedMs}ms acquiring lock at ${lockPath} (${who}).`,
    );
    this.name = "FileLockTimeout";
  }
}

interface LockHolder {
  pid: number;
  acquiredAt: string;
  /** Tells apart two holders in one process. Older lockfiles have none. */
  id?: string;
}

/**
 * The ids of the locks callers in this module are holding right now. A
 * lockfile with this process's pid and one of these ids is held, not
 * abandoned. Another copy of this module (a worker thread) has its own set,
 * so its locks are judged as before, by age.
 */
const heldHere = new Set<string>();

function heldInThisProcess(holder: LockHolder): boolean {
  return holder.pid === process.pid && holder.id !== undefined && heldHere.has(holder.id);
}

let _clockForTests: (() => number) | null = null;

/** Test-only: override the wall clock used for staleness comparisons. */
export function _setClockForTests(clock: (() => number) | null): void {
  _clockForTests = clock;
}

function now(): number {
  return _clockForTests ? _clockForTests() : Date.now();
}

type LockRead =
  | { kind: "held"; holder: LockHolder }
  | { kind: "missing" }
  | { kind: "corrupt" };

/** What is at the lock path: a holder, nothing, or something unparseable. */
function readLock(lockPath: string): LockRead {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "corrupt" };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<LockHolder>;
    if (typeof parsed.pid === "number" && typeof parsed.acquiredAt === "string") {
      const holder: LockHolder = { pid: parsed.pid, acquiredAt: parsed.acquiredAt };
      if (typeof parsed.id === "string") holder.id = parsed.id;
      return { kind: "held", holder };
    }
  } catch {
    // unparseable
  }
  return { kind: "corrupt" };
}

function readHolder(lockPath: string): LockHolder | null {
  const read = readLock(lockPath);
  return read.kind === "held" ? read.holder : null;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    // Signal 0 doesn't actually deliver; kill throws ESRCH if the pid is gone.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM = exists but we can't signal it (still alive).
    return code === "EPERM";
  }
}

/**
 * Remove a lockfile we have judged reclaimable, but only if it is still the
 * same one we judged.
 *
 * Re-reading immediately before the unlink narrows the window in which the
 * original holder released and a *new* holder created its own lockfile at the
 * same path. Without this check the reclaim deletes the new holder's lock and
 * lets two processes into the critical section at once.
 *
 * A lockfile that is already gone is left alone, not treated as corrupt:
 * the caller's existence check can pass and the holder release the lock
 * before this read, and a new holder may link its own lockfile before the
 * unlink. Unlinking then would delete that holder's lock.
 *
 * The window cannot be closed entirely with unlink alone — POSIX has no
 * "remove this file only if it is still this inode" — but what remains needs
 * an unparseable lockfile, which the link-based acquire never writes.
 */
export function _reclaimIfUnchangedForTests(
  lockPath: string,
  expected: LockHolder | null,
): void {
  reclaimIfUnchanged(lockPath, expected);
}

function reclaimIfUnchanged(lockPath: string, expected: LockHolder | null): void {
  const current = readLock(lockPath);
  // Already released: nothing to reclaim, and a new holder may be about to
  // create the file.
  if (current.kind === "missing") return;
  if (expected === null) {
    // Reclaiming an unparseable lockfile. If it parses now, a healthy holder
    // owns it — leave it alone.
    if (current.kind !== "corrupt") return;
  } else if (current.kind !== "held" || !sameHolder(current.holder, expected)) {
    return;
  }
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Someone else cleared it first; the retry loop sorts it out.
  }
}

function sameHolder(a: LockHolder, b: LockHolder): boolean {
  return a.pid === b.pid && a.acquiredAt === b.acquiredAt && a.id === b.id;
}

function tmpPathFor(lockPath: string): string {
  return `${lockPath}.${process.pid}.${Date.now()}.${Math.random()
    .toString(36)
    .slice(2, 10)}.tmp`;
}

/**
 * Rewrite our lockfile with a fresh timestamp, if it is still ours, and
 * return the holder now on disk. The new contents replace the old in one
 * rename, so a reader never sees a half-written lock. A lock that is gone or
 * belongs to someone else is left alone.
 */
function refreshIfOurs(lockPath: string, ours: LockHolder): LockHolder {
  const current = readLock(lockPath);
  if (current.kind !== "held" || !sameHolder(current.holder, ours)) return ours;
  const next: LockHolder = { ...ours, acquiredAt: new Date(now()).toISOString() };
  const tmp = tmpPathFor(lockPath);
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { encoding: "utf-8" });
    fs.renameSync(tmp, lockPath);
    return next;
  } catch {
    // Windows refuses the rename while a reader has the file open; the next
    // refresh tries again.
    try {
      fs.unlinkSync(tmp);
    } catch {
      // tmp gone — fine
    }
    return ours;
  }
}

/** Remove our lockfile, but not one another caller took over as stale. */
function releaseIfOurs(lockPath: string, ours: LockHolder): void {
  const current = readLock(lockPath);
  if (current.kind !== "held" || !sameHolder(current.holder, ours)) return;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Already gone — fine.
  }
}

function isStale(holder: LockHolder | null, staleAfterMs: number): boolean {
  if (!holder) return true;
  // A caller here is still inside, even when it ran past the stale age
  // without refreshing (a stalled event loop, a machine that slept).
  if (heldInThisProcess(holder)) return false;
  const ts = Date.parse(holder.acquiredAt);
  if (!Number.isFinite(ts)) return true;
  if (now() - ts > staleAfterMs) return true;
  return !isProcessAlive(holder.pid);
}

/** Our holder record when the lock was taken, null when someone else holds it. */
function tryAcquire(lockPath: string): LockHolder | null {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true });
  // Write our identity to a per-process temp file FIRST, then atomically
  // link it to the lockfile path. linkSync fails with EEXIST if another
  // process already holds the lock — that's our acquire-or-fail signal.
  // The two-step approach guarantees: when the lockfile exists from any
  // observer's perspective, it ALWAYS has fully-written holder contents
  // (no empty-file race against the staleness reader).
  const payload: LockHolder = {
    pid: process.pid,
    acquiredAt: new Date(now()).toISOString(),
    id: Math.random().toString(36).slice(2, 12),
  };
  const tmp = tmpPathFor(lockPath);
  fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf-8" });
  try {
    fs.linkSync(tmp, lockPath);
    return payload;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return null;
    throw err;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // tmp gone — fine
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Acquire the lock at `lockPath` and run `fn`. The lock is released
 * after `fn` resolves or rejects. Throws FileLockTimeout if it
 * cannot acquire within `timeoutMs`.
 */
export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T> | T,
  opts: FileLockOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxBackoffMs = opts.maxBackoffMs ?? 100;
  const staleAfterMs = opts.staleAfterMs ?? 30_000;
  const start = now();
  let backoff = 5;
  let lastHolder: LockHolder | null;
  let ours: LockHolder;

  while (true) {
    const acquired = tryAcquire(lockPath);
    if (acquired) {
      ours = acquired;
      break;
    }

    lastHolder = readHolder(lockPath);

    if (lastHolder === null) {
      // No holder could be read. Two very different situations look identical
      // here, and treating them the same is what corrupted the lock:
      //
      //   - The lockfile is GONE: the holder released it between our failed
      //     acquire and this read. That is ordinary contention, not staleness.
      //     Deleting "the lockfile" now would delete whichever holder acquired
      //     it in the meantime, putting two processes inside the critical
      //     section. Fall through to the normal wait and retry — tryAcquire is
      //     atomic and settles it.
      //   - The lockfile EXISTS but does not parse: nobody can ever prove it
      //     stale, so every waiter would block until the staleness timeout.
      //     Reclaim it, checking identity first.
      if (fs.existsSync(lockPath)) {
        reclaimIfUnchanged(lockPath, null);
        continue;
      }
    } else if (isStale(lastHolder, staleAfterMs)) {
      reclaimIfUnchanged(lockPath, lastHolder);
      continue;
    }

    if (now() - start >= timeoutMs) {
      throw new FileLockTimeout(lockPath, now() - start, lastHolder ?? undefined);
    }

    await sleep(backoff);
    backoff = Math.min(maxBackoffMs, backoff * 2);
  }

  heldHere.add(ours.id!);
  const refresh =
    opts.refreshMs !== undefined && opts.refreshMs > 0
      ? setInterval(() => {
          ours = refreshIfOurs(lockPath, ours);
        }, opts.refreshMs)
      : undefined;
  refresh?.unref();
  try {
    return await fn();
  } finally {
    if (refresh) clearInterval(refresh);
    heldHere.delete(ours.id!);
    releaseIfOurs(lockPath, ours);
  }
}

/**
 * Synchronous variant for hot paths that already block the event
 * loop (e.g. inside a sync DB transaction). Same semantics, but
 * uses a busy-wait sleep via Atomics.wait on a SharedArrayBuffer.
 */
export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  opts: FileLockOptions = {},
): T {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxBackoffMs = opts.maxBackoffMs ?? 100;
  const staleAfterMs = opts.staleAfterMs ?? 30_000;
  const start = now();
  let backoff = 5;
  let ours: LockHolder;

  while (true) {
    const acquired = tryAcquire(lockPath);
    if (acquired) {
      ours = acquired;
      break;
    }
    const holder = readHolder(lockPath);
    if (holder === null) {
      // See withFileLock above: a missing lockfile is contention, not
      // staleness. Only an existing-but-unparseable lockfile is reclaimed.
      if (fs.existsSync(lockPath)) {
        reclaimIfUnchanged(lockPath, null);
        continue;
      }
    } else if (isStale(holder, staleAfterMs)) {
      reclaimIfUnchanged(lockPath, holder);
      continue;
    }
    if (now() - start >= timeoutMs) {
      throw new FileLockTimeout(lockPath, now() - start, holder ?? undefined);
    }
    sleepSync(backoff);
    backoff = Math.min(maxBackoffMs, backoff * 2);
  }

  heldHere.add(ours.id!);
  try {
    return fn();
  } finally {
    heldHere.delete(ours.id!);
    releaseIfOurs(lockPath, ours);
  }
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const i32 = new Int32Array(sab);
  Atomics.wait(i32, 0, 0, ms);
}
