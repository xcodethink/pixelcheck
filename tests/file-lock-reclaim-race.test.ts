/**
 * The reclaim race that admitted two holders under churn.
 *
 * A waiter that finds the lockfile unreadable reclaims it. If the read fails
 * because the file is already gone (the holder released it), the waiter used
 * to treat that like a corrupt file and unlink the path anyway. A new holder
 * that linked its own lockfile in between lost it, and the next waiter got in
 * while that holder was still inside the critical section. The cross-process
 * smoke test caught it as a child reading a half-written counter file.
 *
 * The window sits between the read and the unlink inside one call, so it is
 * opened here by a read that reports the file missing while a new holder's
 * lockfile appears at the path.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as os from "node:os";
import * as path from "node:path";

const race = { target: "", armed: false };

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (race.armed && file === race.target) {
      race.armed = false;
      real.writeFileSync(
        race.target,
        JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }),
      );
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${race.target}'`), {
        code: "ENOENT",
      });
    }
    return (real.readFileSync as (...a: unknown[]) => unknown)(file, ...rest);
  }) as typeof real.readFileSync;
  return { ...real, readFileSync, default: { ...real, readFileSync } };
});

const fs = await import("node:fs");
const { _reclaimIfUnchangedForTests } = await import("../src/core/file-lock.js");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "file-lock-reclaim-"));
  race.target = path.join(dir, "resource.lock");
});
afterEach(() => {
  race.armed = false;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("reclaiming an unreadable lockfile", () => {
  it("leaves a new holder's lock alone when the old one was already gone", () => {
    race.armed = true;
    _reclaimIfUnchangedForTests(race.target, null);
    expect(race.armed).toBe(false);
    expect(fs.existsSync(race.target)).toBe(true);
  });

  it("leaves a new holder's lock alone when reclaiming a stale holder that was already gone", () => {
    race.armed = true;
    _reclaimIfUnchangedForTests(race.target, { pid: 999_999, acquiredAt: new Date(0).toISOString() });
    expect(fs.existsSync(race.target)).toBe(true);
  });

  it("still removes a lockfile that is there and cannot be parsed", () => {
    fs.writeFileSync(race.target, "{ not json");
    _reclaimIfUnchangedForTests(race.target, null);
    expect(fs.existsSync(race.target)).toBe(false);
  });
});
