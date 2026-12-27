/**
 * Starting and ending a session's browser when the browser does not behave:
 * one that hangs is killed, one that cannot be held to its sites is not
 * used. The "browser" is a node process of its own; the context stands in
 * for Playwright's.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const play = vi.hoisted(() => ({
  launch: undefined as unknown as (dir: string, options: Record<string, unknown>) => Promise<unknown>,
  executable: "",
}));
vi.mock("playwright", () => {
  const type = { launchPersistentContext: (dir: string, options: Record<string, unknown>) => play.launch(dir, options), executablePath: () => play.executable };
  return { chromium: type, firefox: type, webkit: type };
});

import { CallCancelledError, runInCallScope } from "../src/core/call-scope.js";
import { cancelledBrowsersClosed } from "../src/core/browser/close-on-cancel.js";
import { launchSessionBrowser, type SessionLaunch } from "../src/core/session/launch.js";
import { SiteScope } from "../src/core/session/site-scope.js";

const windows = process.platform === "win32";
let dir: string;
let browser: ChildProcess | undefined;
let options: Record<string, unknown> | undefined;
let closes = 0;

/** What the stand-in browser does. */
interface Behaviour {
  /** Whether it ends when it is asked to close. */
  closes?: boolean;
  /** Whether Chromium tells its main process. */
  tellsPid?: boolean;
  /** Whether it takes the rule about which sites it may open. */
  takesSites?: boolean;
  /** Called once the process runs, before the launch returns. */
  started?: () => void;
}

function browserThat({ closes: doesClose = true, tellsPid = true, takesSites = true, started }: Behaviour): void {
  play.launch = async (_dir, given) => {
    options = given;
    const args = given.args as string[];
    // The marker of the launch is in its command line, as in a real browser's.
    const child = (browser = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ...args], { detached: true, stdio: "ignore" }));
    const context = new EventEmitter();
    child.once("exit", () => context.emit("close"));
    started?.();
    return Object.assign(context, {
      cookies: async () => [],
      close: () => {
        closes++;
        if (!doesClose) return new Promise<void>(() => undefined);
        child.kill("SIGKILL");
        return new Promise<void>((resolve) => child.once("exit", () => resolve()));
      },
      browser: () => ({
        newBrowserCDPSession: async () => ({
          on: () => undefined,
          detach: async () => undefined,
          send: async (method: string) => {
            if (method === "Fetch.enable" && !takesSites) throw new Error("not allowed");
            if (method === "SystemInfo.getProcessInfo" && !tellsPid) throw new Error("not known");
            return { processInfo: [{ type: "GPU", id: 1 }, { type: "browser", id: child.pid }] };
          },
        }),
      }),
    });
  };
}
const launch = (over: Partial<SessionLaunch> = {}) => launchSessionBrowser({
  locale: "en-US", timezone: "UTC", headless: true, viewport: { width: 800, height: 600 },
  userDataDir: dir, proxy: { server: "http://127.0.0.1:9", username: "u", password: "p", bypass: "" }, ...over,
});
const ended = (): boolean => browser!.exitCode !== null || browser!.signalCode !== null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-launch-"));
  play.executable = path.join(dir, "no-such-browser");
  closes = 0;
  browser = undefined;
});
afterEach(() => {
  if (browser && !ended()) browser.kill("SIGKILL");
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("closing", () => {
  it("lets a browser that closes do so, which has then saved its logins", async () => {
    browserThat({});
    const session = await launch();
    expect(session.process).toMatchObject({ pid: browser!.pid });
    const gone = new Promise<void>((resolve) => session.onGone(resolve));
    expect(await session.close(5_000)).toBe(true);
    await gone;
  });

  it("kills a browser that hangs, and says that it did not close by itself", async () => {
    browserThat({ closes: false });
    const session = await launch();
    expect(ended()).toBe(false);
    expect(await session.close(50)).toBe(false);
    expect(ended()).toBe(true);
  });

  it.skipIf(windows)("finds a hung browser that never told its process by what it was started with", async () => {
    browserThat({ closes: false, tellsPid: false });
    const session = await runInCallScope(new AbortController().signal, () => launch());
    expect(session.process).toBeNull();
    expect(await session.close(50)).toBe(false);
    expect(ended()).toBe(true);
  });

  it("does not throw when the hung browser has already gone", async () => {
    browserThat({ closes: false });
    const session = await launch();
    const exited = new Promise((resolve) => browser!.once("exit", resolve));
    browser!.kill("SIGKILL");
    await exited;
    expect(await session.close(50)).toBe(false);
  });
});

describe("starting", () => {
  it("closes a browser that cannot be held to its sites, and says why there is no session", async () => {
    browserThat({ takesSites: false });
    await expect(launch({ siteScope: new SiteScope(["shop.example"]) })).rejects.toThrow("The browser could not be told which sites it may open, so it was closed.");
    expect(closes).toBe(1);
    expect(ended()).toBe(true);
  });

  it("opens a saved profile with the browser that can also show a window, when it is there", async () => {
    browserThat({});
    await (await launch({ profile: "shop" })).close(5_000);
    expect(options!.channel).toBeUndefined();
    play.executable = process.execPath;
    await (await launch({ profile: "shop" })).close(5_000);
    expect(options!.channel).toBe("chromium");
    await (await launch()).close(5_000);
    expect(options!.channel).toBeUndefined();
  });

  it("does not leave the browser open when the call was cancelled while it started", async () => {
    const call = new AbortController();
    // A cancel that lands when the browser is up, just before the launch returns.
    browserThat({ closes: true, started: () => call.abort(new Error("the client left")) });
    await expect(runInCallScope(call.signal, () => launch())).rejects.toBeInstanceOf(CallCancelledError);
    await cancelledBrowsersClosed();
    for (let i = 0; i < 100 && !ended(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(ended()).toBe(true);
  });
});
