/**
 * A browser launched inside a tool call goes away when the call is
 * cancelled: at once when it closes normally, and by killing its process
 * group when it has stopped responding.
 *
 * Real Chromium. The process-group cases run on macOS and Linux only.
 */

import { execFileSync, spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

import { CallCancelledError, runInCallScope } from "../../src/core/call-scope.js";
import { launchWithBrowserAutoInstall } from "../../src/core/browser-install.js";

const POSIX = process.platform !== "win32";

/** The process group of the browser started with `args`, found by its marker switch. */
function groupOf(args: string[]): number | undefined {
  const marker = args.find((a) => a.startsWith("--pixelcheck-launch-id="));
  if (!marker) return undefined;
  const out = execFileSync("ps", ["-A", "-o", "pid=,pgid=,args="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && m[1] === m[2] && m[3]!.split(/\s+/).includes(marker)) return Number(m[2]);
  }
  return undefined;
}

/** The marker switch on the command line of process `pid`, or "" when it has none. */
function markerOf(pid: number): string {
  const out = execFileSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" });
  const m = /--pixelcheck-launch-id=([0-9a-f]{16})/.exec(out);
  return m ? m[1]! : "";
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function within(ms: number, done: () => boolean): Promise<number> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`not done within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
  return Date.now() - start;
}

describe("a browser launched inside a tool call", () => {
  it("is launched with a marker switch, and closed as soon as the call is cancelled", async () => {
    const controller = new AbortController();
    let launchArgs: string[] = [];
    const browser = await runInCallScope(controller.signal, () =>
      launchWithBrowserAutoInstall((args) => {
        launchArgs = args;
        return chromium.launch({ headless: true, args });
      }),
    );
    expect(launchArgs).toHaveLength(1);
    expect(launchArgs[0]).toMatch(/^--pixelcheck-launch-id=[0-9a-f]{16}$/);
    const pgid = POSIX ? groupOf(launchArgs) : undefined;
    if (POSIX) expect(pgid).toBeGreaterThan(1);

    controller.abort("cancelled by the test");
    await within(1000, () => !browser.isConnected());
    if (pgid !== undefined) await within(1000, () => !groupAlive(pgid));
  }, 60_000);

  it("is not launched when the call was cancelled already", async () => {
    const controller = new AbortController();
    controller.abort();
    let launched = 0;
    await expect(
      runInCallScope(controller.signal, () =>
        launchWithBrowserAutoInstall(async () => {
          launched++;
          return chromium.launch({ headless: true });
        }),
      ),
    ).rejects.toBeInstanceOf(CallCancelledError);
    expect(launched).toBe(0);
  });

  it("is closed, and the call told, when the cancel lands during the launch", async () => {
    const controller = new AbortController();
    let browser: Browser | undefined;
    await expect(
      runInCallScope(controller.signal, () =>
        launchWithBrowserAutoInstall(async (args) => {
          browser = await chromium.launch({ headless: true, args });
          controller.abort();
          return browser;
        }),
      ),
    ).rejects.toBeInstanceOf(CallCancelledError);
    expect(browser?.isConnected()).toBe(false);
  }, 60_000);

  it.skipIf(!POSIX)("is killed when the cancel lands while the launch is still pending", async () => {
    const controller = new AbortController();
    let pgid: number | undefined;
    // A launch that hangs: a process that carries the marker switch and leads
    // its own group, as Chromium does, and a launch promise that settles only
    // when that process goes, as Playwright's does.
    const pending = runInCallScope(controller.signal, () =>
      launchWithBrowserAutoInstall<never>(
        (args) =>
          new Promise<never>((_resolve, reject) => {
            const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...args], {
              detached: true,
              stdio: "ignore",
            });
            pgid = child.pid;
            child.on("exit", () => reject(new Error("Browser closed before the launch finished.")));
          }),
      ),
    );
    const settled = pending.then(
      () => "resolved",
      (err: unknown) => err,
    );
    try {
      await within(5000, () => pgid !== undefined && groupOf(["--pixelcheck-launch-id=" + markerOf(pgid)]) === pgid);
      controller.abort("cancelled by the test");
      const ms = await within(2000, () => !groupAlive(pgid!));
      expect(ms).toBeLessThan(2000);
      expect(await settled).toBeInstanceOf(CallCancelledError);
    } finally {
      if (pgid !== undefined && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
    }
  }, 30_000);

  it.skipIf(!POSIX)("is killed when the cancel lands before the browser process exists", async () => {
    const controller = new AbortController();
    let pgid: number | undefined;
    // The cancel comes first; the marked process starts 300 ms later, as a
    // browser does when the launch is slow to spawn it.
    const pending = runInCallScope(controller.signal, () =>
      launchWithBrowserAutoInstall<never>(
        (args) =>
          new Promise<never>((_resolve, reject) => {
            setTimeout(() => {
              const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...args], {
                detached: true,
                stdio: "ignore",
              });
              pgid = child.pid;
              child.on("exit", () => reject(new Error("Browser closed before the launch finished.")));
            }, 300);
          }),
      ),
    );
    const settled = pending.then(
      () => "resolved",
      (err: unknown) => err,
    );
    try {
      controller.abort("cancelled by the test");
      await within(5000, () => pgid !== undefined);
      await within(2000, () => !groupAlive(pgid!));
      expect(await settled).toBeInstanceOf(CallCancelledError);
    } finally {
      if (pgid !== undefined && groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
    }
  }, 30_000);

  it.skipIf(!POSIX)("is killed with its process group when it does not close", async () => {
    const controller = new AbortController();
    let launchArgs: string[] = [];
    const browser = await runInCallScope(controller.signal, () =>
      launchWithBrowserAutoInstall((args) => {
        launchArgs = args;
        return chromium.launch({ headless: true, args });
      }),
    );
    const pgid = groupOf(launchArgs)!;
    expect(pgid).toBeGreaterThan(1);
    try {
      // A browser that has stopped responding: close() cannot finish.
      process.kill(-pgid, "SIGSTOP");
      controller.abort();
      const ms = await within(3000, () => !groupAlive(pgid));
      // The close gets 500 ms, then the group is killed.
      expect(ms).toBeGreaterThanOrEqual(400);
      await within(3000, () => !browser.isConnected());
    } finally {
      if (groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
    }
  }, 60_000);
});

describe("a browser launched outside a tool call", () => {
  it("gets no marker switch and is left to its caller", async () => {
    let launchArgs: string[] | undefined;
    const browser = await launchWithBrowserAutoInstall((args) => {
      launchArgs = args;
      return chromium.launch({ headless: true, args });
    });
    try {
      expect(launchArgs).toEqual([]);
      expect(browser.isConnected()).toBe(true);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
