/**
 * The files by which PixelCheck processes know of each other's sessions:
 * counting them, making room, and ending the browser a killed process left.
 *
 * Browsers are stand-ins: real processes, each leading its own group as
 * Chromium does, so that what is killed, and what is not, is real.
 * On Windows every start time read costs a PowerShell start, hence the limit.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { identityOf, killTree, ownIdentity, type ProcessIdentity } from "../src/core/process-identity.js";
import { EVICT_AFTER_IDLE_MS, SessionRecords, type SessionRecord } from "../src/core/session/records.js";
import { running } from "./helpers/processes.js";

const POSIX = process.platform !== "win32";
const MINUTE = 60_000;

if (!POSIX) vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let dir: string;
let clock: number;
let records: SessionRecords;
const started: ChildProcess[] = [];

beforeEach(() => {
  dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "session-records-")), "run");
  clock = Date.now();
  records = new SessionRecords(dir, () => clock);
});

afterEach(async () => {
  for (const child of started.splice(0)) {
    // Its whole group: the helper in it outlives a stand-in that was ended alone.
    if (POSIX) {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // No process of the group is left.
      }
    } else if (child.exitCode === null && child.signalCode === null) {
      // One that a test ended may be gone before Node has heard of it.
      await killTree(child.pid!).catch((err: NodeJS.ErrnoException) => {
        if (alive(child.pid!)) throw err;
      });
    }
  }
  fs.rmSync(path.dirname(dir), { recursive: true, force: true });
});

/** A process that leads its own group, and another one in it, like a browser and its renderer. */
async function standIn(): Promise<{ child: ChildProcess; identity: ProcessIdentity; helper: number; gone: Promise<unknown> }> {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const h = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
       process.stdout.write(h.pid + "\\n"); setInterval(() => {}, 1000);`,
    ],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  started.push(child);
  const [out] = (await once(child.stdout!, "data")) as [Buffer];
  return { child, identity: await identityOf(child.pid!), helper: Number(String(out)), gone: once(child, "exit") };
}

/** The identity of a process that has ended. */
async function deadOwner(): Promise<ProcessIdentity> {
  const { child, identity, gone } = await standIn();
  await killTree(child.pid!);
  await gone;
  return identity;
}

/** `id` in hexadecimal digits, as the real ones are. */
function write(id: string, changes: Partial<SessionRecord>): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `session-${id}.json`);
  const record: SessionRecord = {
    id: `session-${id}`,
    name: `name-${id}`,
    version: "0.0.0",
    owner: ownIdentity(),
    browser: null,
    profile: null,
    busy: false,
    lastUsed: clock,
    idleMs: 30 * MINUTE,
    ...changes,
  };
  fs.writeFileSync(file, JSON.stringify(record));
  return file;
}

const read = (file: string) => JSON.parse(fs.readFileSync(file, "utf-8")) as SessionRecord;
/** One that has ended is not, though its number is in use until Node has collected it. */
const alive = (pid: number): boolean => running([pid]).length > 0;
const reserve = (id: string, limit = 6, profile?: string) =>
  records.reserve({ id: `session-${id}`, name: `name-${id}`, profile, idleMs: 30 * MINUTE }, limit);

describe("a session's record", () => {
  it("says who owns it, and is readable by this user only", async () => {
    await reserve("a1", 6, "work");
    const file = path.join(dir, "session-a1.json");
    expect(read(file)).toMatchObject({ name: "name-a1", owner: ownIdentity(), profile: "work", busy: true, browser: null });
    if (POSIX) {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    const browser = { pid: 4321, start: "epoch/1" };
    expect(await records.update("session-a1", { browser, busy: false })).toBe(true);
    expect(read(file)).toMatchObject({ browser, busy: false });
    records.remove("session-a1");
    expect(fs.existsSync(file)).toBe(false);
    expect(await records.update("session-a1", { busy: true })).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });
});

describe("the sessions of the machine", () => {
  it("are counted over all processes, and the message lists who has them", async () => {
    write("b1", { busy: true });
    write("b2", { owner: await identityOf(process.ppid), lastUsed: clock - 2 * MINUTE });
    const full = reserve("b3", 2);
    await expect(full).rejects.toMatchObject({ code: "session_limit" });
    await expect(full).rejects.toThrow(`- name-b1: in use\n- name-b2 (process ${process.ppid}): unused for 2 min`);
    await reserve("b3", 3);
  });

  it("do not include those of a process that is gone", async () => {
    write("c1", { owner: await deadOwner(), profile: "work" });
    await reserve("c2", 1, "work");
  });

  it("believe an owner that cannot be checked only for as long as it may keep a session", async () => {
    write("d1", { owner: { pid: process.ppid, start: null }, lastUsed: clock - 60 * MINUTE });
    await expect(reserve("d2", 1)).rejects.toMatchObject({ code: "session_limit" });
    write("d1", { owner: { pid: process.ppid, start: null }, lastUsed: clock - 91 * MINUTE });
    await reserve("d2", 1);
  });

  it("of two processes that want the last place, one gets it", async () => {
    const other = new SessionRecords(dir, () => clock);
    write("e1", { busy: true });
    const results = await Promise.allSettled([
      reserve("e2", 2),
      other.reserve({ id: "session-e3", name: "name-e3", profile: undefined, idleMs: MINUTE }, 2),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
});

describe("making room", () => {
  it("ends the browser unused longest, and its owner can see why", async () => {
    const recent = await standIn();
    const oldest = await standIn();
    write("f1", { browser: recent.identity, lastUsed: clock - EVICT_AFTER_IDLE_MS - MINUTE });
    write("f2", { browser: oldest.identity, lastUsed: clock - EVICT_AFTER_IDLE_MS - 2 * MINUTE });
    await reserve("f3", 2);
    await oldest.gone;
    expect(recent.child.exitCode ?? recent.child.signalCode).toBeNull();
    expect(records.wasEvicted("session-f2")).toBe(true);
    expect(records.wasEvicted("session-f1")).toBe(false);
    // Too late for its owner to start a call in it.
    expect(await records.update("session-f2", { busy: true })).toBe(false);
  });

  it("does not take one in use, or one unused for less than five minutes", async () => {
    const busy = await standIn();
    const recent = await standIn();
    write("ab1", { browser: busy.identity, busy: true, lastUsed: clock - 60 * MINUTE });
    write("ab2", { browser: recent.identity, lastUsed: clock - EVICT_AFTER_IDLE_MS + 1_000 });
    await expect(reserve("ab3", 2)).rejects.toMatchObject({ code: "session_limit" });
    expect(alive(busy.child.pid!) && alive(recent.child.pid!)).toBe(true);
    expect(records.wasEvicted("session-ab2")).toBe(false);
  });
});

describe("making room, when a browser's number is another program's by now", () => {
  it("takes the place without touching the other program", async () => {
    const other = await standIn();
    const start = other.identity.start!.replace(/\d+$/, (n) => String(Number(n) - 60_000));
    write("cb1", { browser: { pid: other.identity.pid, start }, lastUsed: clock - 10 * MINUTE });
    await reserve("cb2", 1);
    expect(alive(other.child.pid!)).toBe(true);
  });

  it("does not take the place when it cannot tell", async () => {
    const other = await standIn();
    write("cc1", { browser: { pid: other.identity.pid, start: null }, lastUsed: clock - 10 * MINUTE });
    await expect(reserve("cc2", 1)).rejects.toMatchObject({ code: "session_limit" });
    expect(alive(other.child.pid!)).toBe(true);
    expect(records.wasEvicted("session-cc1")).toBe(false);
  });
});

describe("a saved profile", () => {
  it("belongs to one process at a time", async () => {
    const owner = await standIn();
    write("ba0", { owner: owner.identity, profile: "work" });
    const second = reserve("bb0", 6, "work");
    await expect(second).rejects.toMatchObject({ code: "profile_busy" });
    await expect(second).rejects.toThrow(
      `The saved profile work is in use by session name-ba0 of another PixelCheck process (${owner.child.pid}). Two browsers cannot share a profile`,
    );
    const deleting = records.withFreeProfile("work", async () => "deleted");
    await expect(deleting).rejects.toMatchObject({ code: "profile_busy" });
    await expect(deleting).rejects.toThrow("Close that session first, then forget the profile.");
    await reserve("bc0", 6, "home");
    await killTree(owner.child.pid!);
    await owner.gone;
    expect(await records.withFreeProfile("work", async () => "deleted")).toBe("deleted");
    await reserve("bb0", 6, "work");
  });

  it("waits for the browser a killed process left in it, and ends one that stays", async () => {
    const browser = await standIn();
    if (POSIX) process.kill(-browser.child.pid!, "SIGSTOP");
    write("bd0", { owner: await deadOwner(), browser: browser.identity, profile: "work" });
    await reserve("be0", 6, "work");
    expect(alive(browser.child.pid!)).toBe(false);
  });

  it("gives that browser a moment to end by itself, in which it saves its cookies", async () => {
    const saved = path.join(path.dirname(dir), "saved");
    const browser = spawn(
      process.execPath,
      ["-e", `process.stdout.write("x"); process.stdin.on("end", () => setTimeout(() => { fs.writeFileSync(process.argv[1], ""); process.exit(); }, 150)).resume();`, saved],
      { detached: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    started.push(browser);
    await once(browser.stdout!, "data");
    write("bf0", { owner: await deadOwner(), browser: await identityOf(browser.pid!), profile: "work" });
    browser.stdin!.end();
    const { ended } = await records.sweep();
    // Windows takes longer to look a process up than this one takes to end,
    // so there it can be gone before the sweep comes to it.
    if (POSIX) expect(ended).toBe(1);
    expect(alive(browser.pid!)).toBe(false);
    expect(fs.existsSync(saved)).toBe(true);
  });
});

describe("the browser a killed process left", () => {
  it("is ended with its whole group, also when it is stopped, within two seconds", async () => {
    const browser = await standIn();
    if (POSIX) process.kill(-browser.child.pid!, "SIGSTOP");
    const file = write("ac1", { owner: await deadOwner(), browser: browser.identity });
    const limit = POSIX ? 2_000 : 15_000;
    const start = Date.now();
    expect(await records.sweep()).toEqual({ ended: 1 });
    await browser.gone;
    while (alive(browser.helper) && Date.now() - start < limit) await new Promise((r) => setTimeout(r, 10));
    expect(alive(browser.helper)).toBe(false);
    expect(Date.now() - start).toBeLessThan(limit);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("is left alone when the number belongs to a process that started at another time", async () => {
    const other = await standIn();
    const start = other.identity.start!.replace(/\d+$/, (n) => String(Number(n) - 60_000));
    const file = write("ad1", { owner: await deadOwner(), browser: { pid: other.identity.pid, start } });
    expect(await records.sweep()).toEqual({ ended: 0 });
    expect(alive(other.child.pid!)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("is left alone when its start time was not recorded", async () => {
    const other = await standIn();
    write("ae1", { owner: await deadOwner(), browser: { pid: other.identity.pid, start: null } });
    expect(await records.sweep()).toEqual({ ended: 0 });
    expect(alive(other.child.pid!)).toBe(true);
  });

  it("is not ended while its owner is running", async () => {
    const browser = await standIn();
    const file = write("af1", { browser: browser.identity });
    expect(await records.sweep()).toEqual({ ended: 0 });
    expect(alive(browser.child.pid!)).toBe(true);
    expect(fs.existsSync(file)).toBe(true);
  });

  it("does not keep the sweep from the other files when one cannot be read", async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "session-00.json"), "{ not json");
    const file = write("ba1", { owner: await deadOwner() });
    await records.sweep();
    expect(fs.existsSync(file)).toBe(false);
  });
});
