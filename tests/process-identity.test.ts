/**
 * Telling whether the process that wrote a record is still running.
 *
 * A pid alone does not say: the system gives the number of a process that
 * ended to a new one. The record also holds when its process started.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { commandLines, identityOf, killTree, ownIdentity, pidInUse, stillRunning } from "../src/core/process-identity.js";

const POSIX = process.platform !== "win32";
const children: ChildProcess[] = [];

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
});

function idle(...args: string[]): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ...args], { stdio: "ignore" });
  children.push(child);
  return child;
}

function endedPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

describe("stillRunning", () => {
  it("knows this process by the identity it writes for itself", async () => {
    expect(await stillRunning(ownIdentity())).toBe("yes");
  });

  it("knows another process by the identity read for it", async () => {
    const child = idle();
    const identity = await identityOf(child.pid!);
    expect(identity.pid).toBe(child.pid);
    expect(await stillRunning(identity)).toBe("yes");
  });

  it("says no for a process that ended", async () => {
    expect(await stillRunning({ pid: endedPid(), start: ownIdentity().start })).toBe("no");
  });

  it.runIf(process.platform === "linux")("says no for a process that ended and that its parent never collects", async () => {
    // The shell becomes a program that does not know of the child it had.
    const parent = spawn("sh", ["-c", "sleep 1 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(parent);
    const pid = Number(await new Promise((r) => parent.stdout.once("data", (chunk) => r(String(chunk)))));
    const child = await identityOf(pid);
    expect(await stillRunning(child)).toBe("yes");
    await expect.poll(() => stillRunning(child), { timeout: 10_000 }).toBe("no");
    expect(pidInUse(pid)).toBe(true);
  }, 20_000);

  it("says no when the pid now belongs to a process that started at another time", async () => {
    const child = idle();
    const { start } = await identityOf(child.pid!);
    expect(start).not.toBeNull();
    const earlier = start!.replace(/\d+$/, (n) => String(Number(n) - 3_600_000));
    expect(await stillRunning({ pid: child.pid!, start: earlier })).toBe("no");
  });

  it("does not guess when the start time was not recorded and the pid is in use", async () => {
    expect(await stillRunning({ pid: process.pid, start: null })).toBe("unknown");
  });

  it("does not guess when the start time is in a form it does not know", async () => {
    expect(await stillRunning({ pid: process.pid, start: "some other system" })).toBe("unknown");
  });

  it("says unknown, not no, for a pid that cannot be one", async () => {
    for (const pid of [0, -1, 1.5, Number.NaN]) {
      expect(await stillRunning({ pid, start: null })).toBe("unknown");
    }
  });
});

describe("identityOf", () => {
  it("has no start time for a pid that cannot be one", async () => {
    for (const pid of [0, -1, 1.5, Number.NaN]) expect(await identityOf(pid)).toEqual({ pid, start: null });
  });

  it("has no start time for a process that ended", async () => {
    const pid = endedPid();
    expect(await identityOf(pid)).toEqual({ pid, start: null });
  });
});

describe("killTree", () => {
  it("says that a process is gone", async () => {
    await expect(killTree(endedPid())).rejects.toMatchObject({ code: "ESRCH" });
  });
});

describe.skipIf(!POSIX)("commandLines", () => {
  it("lists the command lines of running processes", async () => {
    const marker = `marker-${process.pid}-${Date.now()}`;
    const child = idle(marker);
    await new Promise((r) => child.once("spawn", r));
    const lines = await commandLines();
    expect(lines?.some((l) => l.includes(marker))).toBe(true);
  });
});
