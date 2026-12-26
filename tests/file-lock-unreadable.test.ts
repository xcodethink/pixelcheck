/**
 * A lockfile that cannot be read is not an abandoned one.
 *
 * Reading a lockfile can fail for a moment while its holder is fine: Windows
 * refuses a read while the file is being deleted or scanned. Such a failure
 * was treated like a damaged lockfile, which is removed, so a live holder
 * lost its lock. Only contents that were read and make no sense say that
 * nobody can be holding the lock.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import * as path from "node:path";

const refusal = { target: "", times: 0 };

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (refusal.times > 0 && file === refusal.target) {
      refusal.times--;
      throw Object.assign(new Error(`EPERM: operation not permitted, open '${refusal.target}'`), { code: "EPERM" });
    }
    return (real.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, readFileSync, default: { ...real, readFileSync } };
});

const fs = await import("node:fs");
const { withFileLock, withFileLockSync, FileLockTimeout } = await import("../src/core/file-lock.js");

let dir: string;
let lockPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-unreadable-"));
  lockPath = path.join(dir, "resource.lock");
  refusal.target = lockPath;
  refusal.times = 0;
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), id: "live-holder" }),
  );
});

afterEach(() => {
  refusal.times = 0;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a lockfile whose read is refused", () => {
  it("is waited for, not removed", async () => {
    refusal.times = 1_000;
    await expect(
      withFileLock(lockPath, () => "in", { timeoutMs: 80, maxBackoffMs: 10 }),
    ).rejects.toBeInstanceOf(FileLockTimeout);
    refusal.times = 0;
    expect(JSON.parse(fs.readFileSync(lockPath, "utf-8")).id).toBe("live-holder");
  });

  it("is waited for by a synchronous caller too", () => {
    refusal.times = 1_000;
    expect(() => withFileLockSync(lockPath, () => "in", { timeoutMs: 80, maxBackoffMs: 10 })).toThrow(FileLockTimeout);
    refusal.times = 0;
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it("is taken once the holder has released it", async () => {
    refusal.times = 2;
    setTimeout(() => fs.unlinkSync(lockPath), 30);
    await expect(withFileLock(lockPath, () => "in", { timeoutMs: 2_000, maxBackoffMs: 10 })).resolves.toBe("in");
  });
});
