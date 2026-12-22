/**
 * The Stagehand open path of `act` and `extract` does not hang on a close.
 *
 * Its close ends the Stagehand session first, then the page and browser.
 * Stagehand's close talks to the browser over its debugging connection, so
 * a browser that has stopped answering can hold it. Here Stagehand is a
 * stand-in whose close never settles; the browser is real Chromium.
 *
 * A failed open closed the browser a second time without a limit; the last
 * test stops the browser while it loads the page, so the open fails with
 * the browser not answering. macOS and Linux only: Windows has no SIGSTOP
 * or process groups.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { act } from "../../src/core/primitives/act.js";
import { extract } from "../../src/core/primitives/extract.js";
import { CLOSE_LIMIT_MS } from "../../src/core/browser/close-on-cancel.js";

const stub = vi.hoisted(() => ({ closes: 0 }));

vi.mock("@browserbasehq/stagehand", () => {
  class Stagehand {
    context = { pages: () => [] };
    constructor(_config: unknown) {}
    async init(): Promise<void> {}
    close(_opts?: unknown): Promise<void> {
      stub.closes++;
      return new Promise<void>(() => {});
    }
  }
  return { Stagehand };
});

const POSIX = process.platform !== "win32";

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

function killGroups(groups: number[]): void {
  for (const g of groups) {
    try {
      process.kill(-g, "SIGKILL");
    } catch {
      // already gone
    }
  }
}

let server: http.Server;
let url: string;
let artifactsRoot: string;
/** Groups present before the test that stops a browser; set per test. */
let before: number[] = [];

beforeAll(async () => {
  artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-close-stagehand-"));
  server = http.createServer((req, res) => {
    if (req.url === "/stall") {
      // Stop the browser that asked, and never answer: the open times out
      // with a browser that no longer answers its own close.
      for (const g of browserGroups().filter((x) => !before.includes(x))) process.kill(-g, "SIGSTOP");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Page</title><h1>Page</h1><button id="go">Go</button>');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(artifactsRoot, { recursive: true, force: true });
});

/** Run `call`, giving up after `limitMs`; returns what happened and how long it took. */
async function timed<T>(call: () => Promise<T>, limitMs: number) {
  const start = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const outcome = await Promise.race([
    call().then((value) => ({ done: true as const, value })),
    new Promise<{ done: false }>((r) => (timer = setTimeout(() => r({ done: false }), limitMs))),
  ]);
  clearTimeout(timer);
  return { outcome, ms: Date.now() - start };
}

describe.skipIf(!POSIX)("the Stagehand open path closes within its limits", () => {
  it("act: a Stagehand close that never settles does not hold the call", async () => {
    before = browserGroups();
    const closes = stub.closes;
    try {
      const { outcome } = await timed(
        () =>
          act({
            url,
            engine: "stagehand",
            steps: [{ type: "click", selector: "#go" }],
            headless: true,
            waitFor: "load",
            artifactsRoot,
          }),
        CLOSE_LIMIT_MS + 20_000,
      );
      expect(outcome.done).toBe(true);
      if (outcome.done) expect(outcome.value.status).toBe("ok");
      expect(stub.closes).toBe(closes + 1);
      // The browser itself was answering, so its own close ended it.
      expect(browserGroups().filter((g) => !before.includes(g))).toEqual([]);
    } finally {
      killGroups(browserGroups().filter((g) => !before.includes(g)));
    }
  }, 60_000);

  it("extract: a Stagehand close that never settles does not hold the call", async () => {
    before = browserGroups();
    const closes = stub.closes;
    try {
      const { outcome } = await timed(
        () =>
          extract({
            url,
            instruction: "read the heading",
            headless: true,
            waitFor: "load",
            artifactsRoot,
            cache: false,
            _callExtract: async () => ({ heading: "Page" }),
          }),
        CLOSE_LIMIT_MS + 20_000,
      );
      expect(outcome.done).toBe(true);
      if (outcome.done) expect(outcome.value.status).toBe("ok");
      expect(stub.closes).toBe(closes + 1);
      expect(browserGroups().filter((g) => !before.includes(g))).toEqual([]);
    } finally {
      killGroups(browserGroups().filter((g) => !before.includes(g)));
    }
  }, 60_000);

  it("act: a failed open with a browser that stopped answering returns within the limits", async () => {
    before = browserGroups();
    try {
      // Outside a tool call nothing is killed: the open's close and the
      // close after it each stop waiting at the limit.
      const { outcome, ms } = await timed(
        () =>
          act({
            url: `${url}stall`,
            engine: "stagehand",
            steps: [{ type: "click", selector: "#go" }],
            headless: true,
            waitFor: "load",
            timeoutMs: 2_000,
            artifactsRoot,
          }),
        2 * CLOSE_LIMIT_MS + 20_000,
      );
      expect(outcome.done).toBe(true);
      if (outcome.done) expect(outcome.value.status).not.toBe("ok");
      expect(ms).toBeLessThan(2_000 + 2 * CLOSE_LIMIT_MS + 5_000);
    } finally {
      killGroups(browserGroups().filter((g) => !before.includes(g)));
    }
  }, 90_000);
});
