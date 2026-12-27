/**
 * Finding the process of a browser by the mark on its command line, and
 * killing it (src/core/browser/close-on-cancel.ts). Stand-in processes.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";

import { killProcessGroup, launchedPid, launchMarkerArg } from "../src/core/browser/close-on-cancel.js";
import { commandLines, PROCESS_MARKS } from "../src/core/process-identity.js";

const children: ChildProcess[] = [];

/** A process that waits, with `marker` among its arguments or in its environment. */
async function waiting(marker: string, detached: boolean, inEnvironment = false): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "console.log('up'); setTimeout(() => {}, 30_000)", "--", ...(inEnvironment ? [] : [marker])], {
    detached,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, ...(inEnvironment ? { [PROCESS_MARKS]: `${marker} --pixelcheck-home=x` } : {}) },
  });
  children.push(child);
  await once(child.stdout!, "data");
  return child;
}

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

describe.skipIf(process.platform === "win32")("the process a browser was launched as", () => {
  it("is the leader of its group that carries the mark", async () => {
    const marker = launchMarkerArg();
    expect(await launchedPid(marker)).toBeNull();
    // Mentions the mark, but leads no group: not the browser.
    await waiting(marker, false);
    expect(await launchedPid(marker)).toBeNull();
    const browser = await waiting(marker, true);
    expect(await launchedPid(marker)).toBe(browser.pid);
  });

  // WebKit on Linux, which does not start with a switch it does not know.
  it.runIf(process.platform === "linux")("is found by the mark in its environment", async () => {
    const marker = launchMarkerArg();
    await waiting(marker, false, true);
    expect(await launchedPid(marker)).toBeNull();
    const browser = await waiting(marker, true, true);
    expect(await launchedPid(marker)).toBe(browser.pid);
    // So does a later process, which leaves the folder of a running browser alone.
    expect((await commandLines())!.some((line) => line.includes(marker) && line.includes("--pixelcheck-home=x"))).toBe(true);
  });

  it("is killed with its group, once", async () => {
    const marker = launchMarkerArg();
    const browser = await waiting(marker, true);
    const ended = once(browser, "exit");
    expect(await killProcessGroup(marker)).toBe(true);
    expect((await ended)[1]).toBe("SIGKILL");
    expect(await killProcessGroup(marker)).toBe(false);
  });
});
