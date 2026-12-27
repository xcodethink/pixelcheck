/**
 * What a caller is told about a session it cannot have now, and what is
 * read from this machine before one is opened: the queue for a session, one
 * that another process ended, the list when there are too many, a window
 * where there is no screen, and the profiles on disk. The browser is a
 * stand-in, as in browser-sessions.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CallCancelledError } from "../src/core/call-scope.js";
import { withFileLock, withFileLockSync } from "../src/core/file-lock.js";
import { policyFromEnv } from "../src/core/net-guard/policy.js";
import { HANDOFF_TIMES, whyNoWindow } from "../src/core/session/handoff.js";
import { savedProfiles } from "../src/core/session/index.js";
import { checkName } from "../src/core/session/options.js";
import { SessionRecords } from "../src/core/session/records.js";
import { BrowserSessionRegistry } from "../src/core/session/registry.js";
import { checkSites } from "../src/core/session/site-scope.js";
import { Turns } from "../src/core/session/turns.js";
import { FakeBrowser, tick } from "./helpers/fake-session-browser.js";

let home: string;
beforeEach(() => void (home = fs.mkdtempSync(path.join(os.tmpdir(), "session-limits-"))));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("the queue for a session", () => {
  it("tells a call that gave up what runs there, and that it did nothing itself", async () => {
    const turns = new Turns("shop", 40);
    const done = await turns.take("act");
    await expect(turns.take("see")).rejects.toThrow(/^Session shop is busy: an? act call has been running in it for [^,]+\. This call waited .* and did nothing\. Try again/);
    done();
    (await turns.take("see"))();
    expect(turns.free).toBe(true);
  });

  it("lets one call in at a time, also when a turn is given back twice", async () => {
    const turns = new Turns("shop", 5_000);
    const in_: string[] = [];
    const first = await turns.take("act");
    const second = turns.take("see").then((done) => (in_.push("second"), done));
    void turns.take("judge").then(() => in_.push("third"));
    first();
    const secondDone = await second;
    first();
    await tick();
    expect(in_).toEqual(["second"]);
    expect(turns.tool).toBe("see");
    secondDone();
    await tick();
    expect(in_).toEqual(["second", "third"]);
  });

  it("does not take in a call that was cancelled before it came", async () => {
    const turns = new Turns("shop");
    await expect(turns.take("see", AbortSignal.abort("not needed"))).rejects.toBeInstanceOf(CallCancelledError);
    expect(turns.free).toBe(true);
  });
});

describe("a session that is not there any more, or cannot be opened", () => {
  let registry: BrowserSessionRegistry;
  let opened: FakeBrowser[];
  beforeEach(() => {
    opened = [];
    registry = new BrowserSessionRegistry({
      launch: async (opts) => {
        const browser = new FakeBrowser(opts);
        opened.push(browser);
        return browser;
      },
      records: new SessionRecords(path.join(home, "run")),
      policy: policyFromEnv,
      profileDir: (p) => path.join(home, "profiles", p),
      maxSessions: 2,
      maxOnMachine: 6,
      idleMs: 60_000,
      turnWaitMs: 30_000,
      handoff: HANDOFF_TIMES,
      whyNoWindow: () => undefined,
    });
  });
  afterEach(() => registry.stop(0));

  const visit = (name: string, url: string) => registry.run({ name, tool: "see" }, async (lease) => lease.page.goto(url));

  it("says so to the next call when another process needed its place", async () => {
    await visit("shop", "http://shop.example/");
    const [record] = fs.readdirSync(path.join(home, "run")).filter((n) => n.endsWith(".json"));
    const file = path.join(home, "run", record!);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), evicted: true }));
    opened[0]!.disappear();
    await tick();
    const notices = await registry.run({ name: "shop", tool: "see" }, async (lease) => lease.notices);
    expect(notices).toMatchObject([{ code: "session_evicted" }]);
    expect(notices[0]!.text).toContain("Session shop had been closed to make room for another one");
    expect(notices[0]!.text).toContain("Its tabs and its sign-ins are gone.");
  });

  it("lists those that are open, by the site alone, when there are as many as there may be", async () => {
    await visit("one", "data:text/html,a page's own words");
    await visit("two", "https://shop.example/account?user=someone");
    const err = await visit("three", "http://a.example/").then(() => undefined, (e: Error) => e.message);
    expect(err).toMatch(/- one: unused for [^,]+, at data:\n/);
    expect(err).toMatch(/- two: unused for [^,]+, at https:\/\/shop\.example\n/);
    expect(err).not.toContain("words");
    expect(err).not.toContain("someone");
  });
});

describe("a window for a person", () => {
  const onLinux = (): void => void vi.stubGlobal("process", new Proxy(process, { get: (t, k) => (k === "platform" ? "linux" : Reflect.get(t, k)) }));

  it("is not promised without the browser that can show one", () => {
    vi.spyOn(chromium, "executablePath").mockReturnValue(path.join(home, "not-there"));
    expect(whyNoWindow()).toContain("pixelcheck install --headed");
  });

  it("is not promised on Linux without a screen", () => {
    vi.spyOn(chromium, "executablePath").mockReturnValue(process.execPath);
    onLinux();
    for (const [x, wayland, there] of [["", "", false], [":0", "", true], ["", "wayland-0", true]] as const) {
      vi.stubEnv("DISPLAY", x);
      vi.stubEnv("WAYLAND_DISPLAY", wayland);
      expect(whyNoWindow() === undefined, `${x}|${wayland}`).toBe(there);
    }
  });
});

describe("what a session is opened with", () => {
  it("lists the saved profiles by name, and nothing else that lies there", () => {
    vi.stubEnv("PIXELCHECK_HOME", home);
    expect(savedProfiles()).toEqual([]);
    for (const name of ["work", "a-shop", ".Trash", "Not A Name"]) fs.mkdirSync(path.join(home, "profiles", name), { recursive: true });
    fs.writeFileSync(path.join(home, "profiles", "note"), "");
    expect(savedProfiles()).toEqual(["a-shop", "work"]);
  });

  it("quotes a site or a name it cannot use, and cuts a long one", () => {
    expect(() => checkSites(["shop.example", undefined])).toThrow("undefined in `sites` is not a site.");
    expect(() => checkSites([`https://${"a".repeat(90)}/`])).toThrow(/^"https:\/\/a{70}… in `sites` is not a site/);
    expect(() => checkSites([])).toThrow("must be a list of 1 to");
    expect(() => checkName("profile", "N".repeat(70))).toThrow(`"${"N".repeat(59)}…" is not a usable profile name.`);
  });
});

describe("a lock file", () => {
  const holder = (over: object) => JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString(), id: "other", ...over });

  it("that names no process, or no time, does not lock anyone out", async () => {
    const lock = path.join(home, "x.lock");
    for (const contents of [holder({ pid: 0 }), holder({ pid: -1 }), holder({ pid: 1.5 }), holder({ acquiredAt: "earlier" })]) {
      fs.writeFileSync(lock, contents);
      expect(await withFileLock(lock, () => "in", { timeoutMs: 2_000 }), contents).toBe("in");
      expect(fs.readdirSync(home)).toEqual([]);
    }
  });

  it("that was removed or spoiled meanwhile does not fail the work it was held for", async () => {
    const lock = path.join(home, "x.lock");
    expect(await withFileLock(lock, () => (fs.rmSync(lock), "done"))).toBe("done");
    expect(withFileLockSync(lock, () => (fs.writeFileSync(lock, "{"), "done"))).toBe("done");
    // Not ours to remove: it could be another's by now. The next one clears it.
    expect(fs.readFileSync(lock, "utf-8")).toBe("{");
    expect(withFileLockSync(lock, () => "in")).toBe("in");
  });
});
