/**
 * Starting Firefox and WebKit (src/core/browser/other-browsers.ts): it is never
 * downloaded by a call, and it runs with a home folder of its own that is
 * gone when it is.
 */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Browser, LaunchOptions } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { OtherBrowser } from "../src/core/browser/browser-name.js";
import { findBrowser, homeCleared, launchOther } from "../src/core/browser/other-browsers.js";
import { runInCallScope } from "../src/core/call-scope.js";
import { policyFromEnv } from "../src/core/net-guard/policy.js";
import { closeScope, runWithNetGuard } from "../src/core/net-guard/scope.js";

let root: string;
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) saved[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "other-browsers-"));
  setEnv("PLAYWRIGHT_BROWSERS_PATH", root);
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

/** Put a file where the browser's executable belongs. */
function plant(name: OtherBrowser = "firefox"): string {
  const { executablePath } = findBrowser(name)!;
  fs.mkdirSync(path.dirname(executablePath), { recursive: true });
  fs.writeFileSync(executablePath, "");
  return executablePath;
}

/** A browser that has started, and says when it ends. `pid` is its process, where Playwright keeps it. */
class Started extends EventEmitter {
  /** Its process as Node has it, which says "close" once nothing holds its pipes any more. */
  readonly child: EventEmitter;
  constructor(pid: number | undefined) {
    super();
    this.child = Object.assign(new EventEmitter(), { pid });
    if (pid !== undefined) Object.assign(this, { _connection: { toImpl: () => ({ options: { browserProcess: { process: this.child } } }) } });
  }
  newContext = (): void => undefined;
  close = async (): Promise<void> => void this.emit("disconnected");
}

/** Start one; returns what it was started with. */
async function start(options: LaunchOptions = {}, pid?: number, name: OtherBrowser = "firefox"): Promise<{ given: LaunchOptions; browser: Started }> {
  const browser = new Started(pid);
  let given: LaunchOptions = {};
  await launchOther(name, options, async (_type, opts) => {
    given = opts;
    return browser as unknown as Browser;
  });
  return { given, browser };
}

describe("findBrowser", () => {
  it("looks where Playwright's browsers are now, and says whether it is there", () => {
    const missing = findBrowser("firefox")!;
    expect(missing.executablePath.startsWith(path.join(root, "firefox-"))).toBe(true);
    expect(missing.present).toBe(false);
    expect(plant()).toBe(missing.executablePath);
    expect(findBrowser("firefox")!.present).toBe(true);
  });
});

describe("launchOther", () => {
  it("does not start or download a browser that is not installed, and says how to install it", async () => {
    const launch = vi.fn();
    const began = performance.now();
    await expect(launchOther("firefox", {}, launch)).rejects.toThrow(
      /^Firefox is not installed\. .*`pixelcheck install firefox`.*leave out `browser`/,
    );
    expect(performance.now() - began).toBeLessThan(1_000);
    expect(launch).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it("gives it a home folder of its own", async () => {
    plant();
    setEnv("XDG_CONFIG_HOME", "/somewhere/config");
    setEnv("XDG_CACHE_HOME", "/somewhere/cache");
    const { given, browser } = await start({ headless: true });
    const home = given.env!.HOME!;
    expect(path.basename(home)).toMatch(/^pixelcheck-home-/);
    expect(given.env!.CFFIXED_USER_HOME).toBe(home);
    expect(given.env!.PATH).toBe(process.env.PATH);
    expect(given.env!.XDG_CONFIG_HOME).toBeUndefined();
    expect(given.env!.XDG_CACHE_HOME).toBeUndefined();
    expect(given.headless).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    // Named on its command line, so that a later process sees it is in use.
    expect(given.args!.join(" ")).toContain(path.basename(home));
    await browser.close();
    await homeCleared(browser);
    expect(fs.existsSync(home)).toBe(false);
  });

  it("deletes the folder of a browser that ended by itself", async () => {
    plant();
    const { given, browser } = await start();
    browser.emit("disconnected");
    await vi.waitFor(() => expect(fs.existsSync(given.env!.HOME!)).toBe(false));
  });

  it("waits until the browser's process has ended, which would make the folder again", async () => {
    plant();
    // In a process group of its own, as Playwright starts a browser.
    const child = spawn(process.execPath, ["-e", "setTimeout(() => undefined, 60_000)"], { detached: true, stdio: "ignore" });
    try {
      const { given, browser } = await start({}, child.pid);
      browser.emit("disconnected");
      await new Promise((r) => setTimeout(r, 300));
      expect(fs.existsSync(given.env!.HOME!)).toBe(true);
      child.once("close", () => browser.child.emit("close"));
      child.kill("SIGKILL");
      await homeCleared(browser);
      expect(fs.existsSync(given.env!.HOME!)).toBe(false);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("waits for the browser's other processes too, which WebKit has outside of its group", async () => {
    plant("webkit");
    const child = spawn(process.execPath, ["-e", ""], { detached: true, stdio: "ignore" });
    await new Promise((ended) => child.once("close", ended));
    const { given, browser } = await start({}, child.pid, "webkit");
    browser.emit("disconnected");
    await new Promise((r) => setTimeout(r, 300));
    expect(fs.existsSync(given.env!.HOME!)).toBe(true);
    browser.child.emit("close");
    await homeCleared(browser);
    expect(fs.existsSync(given.env!.HOME!)).toBe(false);
  });

  it("deletes the folder when the browser does not start", async () => {
    plant();
    let home = "";
    const launching = launchOther("firefox", {}, async (_type, opts) => {
      home = opts.env!.HOME!;
      expect(fs.existsSync(home)).toBe(true);
      throw new Error("it crashed");
    });
    await expect(launching).rejects.toThrow("it crashed");
    expect(fs.existsSync(home)).toBe(false);
  });

  it("starts the executable that was found, wherever the browsers were when Playwright was loaded", async () => {
    const executable = plant();
    const { given, browser } = await start();
    expect(given.executablePath).toBe(executable);
    await browser.close();
  });

  it("ends soon when its owner is killed, also with a page that is stuck", async () => {
    plant();
    const { given, browser } = await start();
    expect(given.firefoxUserPrefs).toMatchObject({ "dom.ipc.tabs.shutdownTimeoutSecs": 1, "toolkit.shutdown.fastShutdownStage": 1 });
    await browser.close();
  });

  it("has no WebRTC or WebTransport behind the network guard, which their UDP would go around", async () => {
    plant();
    const off = { "media.peerconnection.enabled": false, "network.webtransport.enabled": false };
    const outside = await start();
    expect(outside.given.firefoxUserPrefs).not.toMatchObject(off);
    await outside.browser.close();

    const guarded = runWithNetGuard(policyFromEnv(), () => start());
    const { given, browser } = await guarded.result;
    expect(given.firefoxUserPrefs).toMatchObject(off);
    // Chromium's switch for the same.
    expect(given.args!.join(" ")).not.toContain("force-webrtc");
    await browser.close();
    await closeScope(guarded.scope);
  });

  it("switches the same off in WebKit, and gives it none of Firefox's settings", async () => {
    plant("webkit");
    const settings = (given: LaunchOptions) => given.args!.find((a) => a.startsWith("--webkit-settings="));
    const outside = await start({}, undefined, "webkit");
    expect(settings(outside.given)).toBeUndefined();
    await outside.browser.close();

    const guarded = runWithNetGuard(policyFromEnv(), () => start({}, undefined, "webkit"));
    const { given, browser } = await guarded.result;
    // It does not start when told of a setting it lacks, as it lacks the one for WebRTC on Windows.
    expect(JSON.parse(settings(given)!.split("=")[1]!)).toEqual(
      process.platform === "win32" ? { WebTransportEnabled: false } : { PeerConnectionEnabled: false, WebTransportEnabled: false },
    );
    expect(given.firefoxUserPrefs).toBeUndefined();
    expect(given.env!.HOME).toContain("pixelcheck-home-");
    await browser.close();
    await closeScope(guarded.scope);
  });

  it("carries the mark by which a cancelled call finds its process", async () => {
    plant();
    const { given, browser } = await runInCallScope(new AbortController().signal, () => start());
    expect(given.args!.some((a) => a.startsWith("--pixelcheck-launch-id="))).toBe(true);
    await browser.close();
  });

  it("carries its marks in the environment where WebKit does not start with a switch it does not know", async () => {
    plant("webkit");
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    try {
      const { given, browser } = await runInCallScope(new AbortController().signal, () => start({}, undefined, "webkit"));
      expect(given.args).toEqual([]);
      const marks = given.env!.PIXELCHECK_PROCESS_MARKS!;
      expect(marks).toMatch(/^--pixelcheck-launch-id=[0-9a-f]{16} --pixelcheck-home=\S+$/);
      expect(marks).toContain(path.basename(given.env!.HOME!));
      await browser.close();
      await homeCleared(browser);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("names WebKit's first page before its marks on Windows, where the first switch it does not know is taken for one", async () => {
    plant("webkit");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const { given, browser } = await start({}, undefined, "webkit");
      expect(given.args).toEqual(["about:blank", expect.stringMatching(/^--pixelcheck-home=/)]);
      await browser.close();
      await homeCleared(browser);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
