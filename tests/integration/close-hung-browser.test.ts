/**
 * Closing a page whose browser has stopped answering does not hang.
 *
 * A browser that stops answering held `close()` for 30 seconds or more, and
 * only a cancelled call killed it. The ordinary close of a one-shot tool's
 * page now gives up after `CLOSE_LIMIT_MS`; inside a tool call it then kills
 * the browser's process group, so the long-lived MCP server keeps nothing.
 *
 * Real Chromium, stopped with SIGSTOP so it cannot answer. macOS and Linux
 * only: Windows has no SIGSTOP or process groups.
 */

import { execFileSync } from "node:child_process";
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchAndOpenPage } from "../../src/core/browser/open-page.js";
import { CLOSE_LIMIT_MS } from "../../src/core/browser/close-on-cancel.js";
import { runInCallScope } from "../../src/core/call-scope.js";

const POSIX = process.platform !== "win32";

let server: http.Server;
let url: string;

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Page</title><h1>Page</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

/** Process groups of the browsers this process launched (each Chromium leads its own group). */
function browserGroups(): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,args="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const groups: number[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[2]) !== process.pid || m[1] !== m[3]) continue;
    if (/chrom|headless_shell/i.test(m[4]!)) groups.push(Number(m[3]));
  }
  return groups;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function open() {
  return launchAndOpenPage({
    url,
    viewport: { width: 800, height: 600 },
    locale: "en-US",
    timezone: "UTC",
    timeoutMs: 30_000,
    waitFor: "load",
    headless: true,
  });
}

/** Stop the page's browser, then time its close; give up and kill it after `limitMs`. */
async function closeStopped(opened: Awaited<ReturnType<typeof open>>, before: number[]) {
  const groups = browserGroups().filter((g) => !before.includes(g));
  expect(groups).toHaveLength(1);
  const pgid = groups[0]!;
  process.kill(-pgid, "SIGSTOP");
  const start = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const limitMs = CLOSE_LIMIT_MS + 5_000;
  const outcome = await Promise.race([
    opened.close().then(() => "closed" as const),
    new Promise<"hung">((r) => (timer = setTimeout(() => r("hung"), limitMs))),
  ]);
  clearTimeout(timer);
  return { pgid, outcome, ms: Date.now() - start };
}

describe.skipIf(!POSIX)("closing a page whose browser stopped answering", () => {
  it("inside a tool call, gives up after the limit and kills the browser", async () => {
    const before = browserGroups();
    const controller = new AbortController();
    const opened = await runInCallScope(controller.signal, () => open());
    const { pgid, outcome, ms } = await closeStopped(opened, before);
    try {
      expect(outcome).toBe("closed");
      expect(ms).toBeLessThan(CLOSE_LIMIT_MS + 3_000);
      await new Promise((r) => setTimeout(r, 200));
      expect(groupAlive(pgid)).toBe(false);
    } finally {
      if (groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
    }
  }, 60_000);

  it("outside a tool call, gives up after the limit and leaves the browser to Playwright", async () => {
    const before = browserGroups();
    const opened = await open();
    const { pgid, outcome, ms } = await closeStopped(opened, before);
    try {
      expect(outcome).toBe("closed");
      expect(ms).toBeLessThan(CLOSE_LIMIT_MS + 3_000);
    } finally {
      if (groupAlive(pgid)) process.kill(-pgid, "SIGKILL");
    }
  }, 60_000);
});
