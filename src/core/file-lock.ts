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
 *  - Remove or replace: whoever takes an existing lockfile away (a waiter
 *    reclaiming it, its holder releasing or refreshing it) first makes a
 *    marker directory next to it, `<lockfile>.removing`, and reads the
 *    lockfile again while holding it. Making a directory either succeeds or
 *    fails, so one process at a time can do this, and what it read is still
 *    what it removes.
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
  | { kind: "corrupt" }
  | { kind: "unreadable" };

/**
 * What is at the lock path: a holder, nothing, contents that make no sense,
 * or a file that could not be read just now. The last says nothing about
 * the holder: Windows refuses a read while a file is being deleted or
 * scanned, so it is waited for, never removed.
 */
function readLock(lockPath: string): LockRead {
  let raw: string;
  try {
    raw = fs.readFileSync(lockPath, "utf-8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unreadable" };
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
 * How long a removal marker may exist before the process that made it is
 * taken to have been killed. It is held for a few file operations.
 */
const MARKER_ABANDONED_MS = 2_000;

/** Longer than an abandoned marker lasts, so a release outwaits one. */
const RELEASE_LIMIT_MS = 2 * MARKER_ABANDONED_MS;

/**
 * Run `change`, which removes or replaces the lockfile, as the only process
 * doing so. Returns whether it ran: false means another process is at it,
 * or one was killed at it, and the caller tries again a moment later.
 *
 * A lockfile only ever appears by being linked into an empty place, and
 * only goes away in here, so while `change` runs the lockfile it reads is
 * the one it removes.
 */
function asOnlyRemover(lockPath: string, change: () => void): boolean {
  const marker = `${lockPath}.removing`;
  try {
    fs.mkdirSync(marker);
  } catch {
    removeAbandonedMarker(marker);
    return false;
  }
  try {
    change();
  } finally {
    try {
      fs.rmdirSync(marker);
    } catch {
      // Held for a moment by a scanner: it is cleared as abandoned later.
    }
  }
  return true;
}

/**
 * Clear a marker left by a process killed while it held it. The marker is
 * moved aside first, which only one process can do. If what was moved is
 * not the old marker that was judged, another process had just made it, and
 * it is put back.
 */
function removeAbandonedMarker(marker: string): void {
  const aside = tmpPathFor(marker);
  try {
    const judged = fs.statSync(marker);
    // Real time, not the test clock: the file system stamped the marker. A
    // stamp in the future (the clock was set back) is as good as an old one.
    if (Math.abs(Date.now() - judged.mtimeMs) <= MARKER_ABANDONED_MS) return;
    fs.renameSync(marker, aside);
    const moved = fs.statSync(aside);
    if (moved.ino === judged.ino && moved.mtimeMs === judged.mtimeMs) fs.rmdirSync(aside);
    else fs.renameSync(aside, marker);
  } catch {
    // Gone, or another process is clearing it.
  }
}

/** Test-only: what a waiter does with a lockfile it judged abandoned. */
export function _reclaimIfUnchangedForTests(
  lockPath: string,
  expected: LockHolder | null,
): void {
  reclaimIfUnchanged(lockPath, expected);
}

/**
 * Remove a lockfile judged abandoned, if it is still the one that was
 * judged; `expected` is its holder, or null for contents that make no
 * sense. A lockfile that is gone by now, or belongs to a new holder, is left
 * alone. Returns whether it was removed.
 */
function reclaimIfUnchanged(lockPath: string, expected: LockHolder | null): boolean {
  let removed = false;
  asOnlyRemover(lockPath, () => {
    const current = readLock(lockPath);
    const unchanged =
      expected === null
        ? current.kind === "corrupt"
        : current.kind === "held" && sameHolder(current.holder, expected);
    if (!unchanged) return;
    try {
      fs.unlinkSync(lockPath);
      removed = true;
    } catch {
      // Refused for now; the caller waits and tries again.
    }
  });
  return removed;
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
  let onDisk = ours;
  // Not the only remover right now: the next refresh tries again.
  asOnlyRemover(lockPath, () => {
    const current = readLock(lockPath);
    if (current.kind !== "held" || !sameHolder(current.holder, ours)) return;
    const next: LockHolder = { ...ours, acquiredAt: new Date(now()).toISOString() };
    const tmp = tmpPathFor(lockPath);
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { encoding: "utf-8" });
      fs.renameSync(tmp, lockPath);
      onDisk = next;
    } catch {
      // Windows refuses the rename while a reader has the file open; the next
      // refresh tries again.
      try {
        fs.unlinkSync(tmp);
      } catch {
        // tmp gone — fine
      }
    }
  });
  return onDisk;
}

/**
 * Remove our lockfile, but not one another caller took over as stale.
 * Returns whether there is nothing left to do; false means it could not be
 * done yet and is worth another try.
 */
function releaseIfOurs(lockPath: string, ours: LockHolder): boolean {
  const before = readLock(lockPath);
  if (before.kind === "missing" || before.kind === "corrupt") return true;
  if (before.kind === "held" && !sameHolder(before.holder, ours)) return true;
  let done = false;
  asOnlyRemover(lockPath, () => {
    const current = readLock(lockPath);
    if (current.kind === "unreadable") return;
    if (current.kind === "held" && sameHolder(current.holder, ours)) {
      try {
        fs.unlinkSync(lockPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
    }
    done = true;
  });
  return done;
}

function isStale(holder: LockHolder, staleAfterMs: number): boolean {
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
 * One try for the lock: ours, worth trying again at once (an abandoned
 * lockfile was just removed), or to be waited for, with its holder when
 * that could be read.
 *
 * Only two lockfiles are removed: one whose holder is judged stale, and one
 * whose contents were read and make no sense, which nobody can ever prove
 * stale. One that is missing was released a moment ago, and one that could
 * not be read may be held; both are waited for like a held lock.
 */
type Attempt = { ours: LockHolder } | { again: true } | { wait: LockHolder | undefined };

function attempt(lockPath: string, staleAfterMs: number): Attempt {
  const ours = tryAcquire(lockPath);
  if (ours) return { ours };
  const read = readLock(lockPath);
  if (read.kind === "held") {
    if (isStale(read.holder, staleAfterMs) && reclaimIfUnchanged(lockPath, read.holder)) return { again: true };
    return { wait: read.holder };
  }
  if (read.kind === "corrupt" && reclaimIfUnchanged(lockPath, null)) return { again: true };
  return { wait: undefined };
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
  let ours: LockHolder;

  while (true) {
    const got = attempt(lockPath, staleAfterMs);
    if ("ours" in got) {
      ours = got.ours;
      break;
    }
    if ("again" in got) continue;
    if (now() - start >= timeoutMs) {
      throw new FileLockTimeout(lockPath, now() - start, got.wait);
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
    const giveUpAt = Date.now() + RELEASE_LIMIT_MS;
    while (!releaseIfOurs(lockPath, ours) && Date.now() < giveUpAt) await sleep(5);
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
    const got = attempt(lockPath, staleAfterMs);
    if ("ours" in got) {
      ours = got.ours;
      break;
    }
    if ("again" in got) continue;
    if (now() - start >= timeoutMs) {
      throw new FileLockTimeout(lockPath, now() - start, got.wait);
    }
    sleepSync(backoff);
    backoff = Math.min(maxBackoffMs, backoff * 2);
  }

  heldHere.add(ours.id!);
  try {
    return fn();
  } finally {
    heldHere.delete(ours.id!);
    const giveUpAt = Date.now() + RELEASE_LIMIT_MS;
    while (!releaseIfOurs(lockPath, ours) && Date.now() < giveUpAt) sleepSync(5);
  }
}

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const i32 = new Int32Array(sab);
  Atomics.wait(i32, 0, 0, ms);
}
