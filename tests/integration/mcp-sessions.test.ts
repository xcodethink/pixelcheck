/**
 * `see` and `act` with a `session`, and the `session` tool, through the real
 * MCP server (dist/, so `npm run build` first) with real Chromium.
 *
 * What a session does without the tools is in
 * tests/integration/browser-sessions.test.ts, and which arguments become
 * which session in tests/mcp-session-call.test.ts.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { browserSessions, stopBrowserSessions } from "../../src/core/session/index.js";
import { seeTool } from "../../src/mcp/tools/see.js";
import { startRealServer, waitUntil, type RealServer } from "../helpers/real-server.js";
import { textOf } from "../helpers/reply-text.js";

const POSIX = process.platform !== "win32";

let site: http.Server;
let origin: string;
let orders = 0;
let homeHits = 0;
let workspace: string;
let server: RealServer;

/** Runs the page's own thread for `ms`, after the order has reached the server. */
const orderAndFreeze = (ms: number): string =>
  `const x = new XMLHttpRequest(); x.open('POST', '/order', false); x.send(); const end = Date.now() + ${ms}; while (Date.now() < end);`;

const PAGES: Record<string, string> = {
  "/login": `<title>Log in</title><form><input id="pw" name="pw" type="password"><button id="go">Log in</button></form>`,
  "/shop": `<title>Shop</title><h1>Shop</h1><button id="order" onclick="${orderAndFreeze(40_000)}">Order</button>`,
  "/stuck": `<title>Stuck</title><h1>Stuck</h1><button id="stop" onclick="setTimeout(() => { for (;;); }, 0)">Stop</button>`,
};

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sessions-"));
  site = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/order") {
      orders++;
      res.end();
      return;
    }
    if (url.pathname === "/login" && url.searchParams.has("pw")) {
      res.writeHead(302, { "set-cookie": "user=ana; Path=/; Max-Age=86400", location: "/home" }).end();
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (url.pathname === "/home") homeHits++;
    const user = /user=ana/.test(req.headers.cookie ?? "") ? "ana" : "nobody";
    res.end(
      `<!doctype html>${PAGES[url.pathname] ?? `<title>Home of ${user}</title><h1>Hello ${user}</h1><input id="note" oninput="document.title += ': ' + this.value">`}`,
    );
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const title = (json: { title: string }): string => /^<<<[^>]*>>>(.*)<<<END:/.exec(json.title)![1]!;

describe("tools that share a session", () => {
  beforeEach(async () => {
    server = await startRealServer(fs.mkdtempSync(path.join(workspace, "home-")));
  });
  afterEach(() => server.close());

  it("find the sign-in and what was typed as the last call left them", async () => {
    const signIn = await server.call("act", {
      session: "shop",
      url: `${origin}/login`,
      steps: [{ type: "fill", selector: "#pw", value: "a password" }, { type: "click", selector: "#go" }],
    });
    expect(signIn.json).toMatchObject({ status: "ok", url_final: `${origin}/home` });
    const typed = await server.call("act", { session: "shop", steps: [{ type: "fill", selector: "#note", value: "two boxes" }] });
    expect(typed.json).toMatchObject({ status: "ok", url_input: `${origin}/home` });

    // The page as it is, not opened again.
    const look = await server.call("see", { session: "shop" });
    expect(look.json).toMatchObject({ status: "ok", url_input: `${origin}/home`, url_final: `${origin}/home` });
    expect(title(look.json)).toBe("Home of ana: two boxes");
    // Opened again, and still signed in.
    expect(title((await server.call("see", { session: "shop", url: `${origin}/home` })).json)).toBe("Home of ana");

    expect(title((await server.call("see", { session: "other", url: `${origin}/home` })).json)).toBe("Home of nobody");
    expect(title((await server.call("see", { url: `${origin}/home` })).json)).toBe("Home of nobody");
    expect(server.records()).toHaveLength(2);
  }, 120_000);

  it("are told what is open, and close it", async () => {
    await server.call("see", { session: "shop", url: `${origin}/home` });
    await server.call("see", { session: "forum", url: `${origin}/login`, headless: true, locale: "de-DE" });
    const { json: list } = await server.call("session", { action: "list" });
    expect(list.sessions).toEqual([
      { name: "shop", url: expect.stringContaining(`${origin}/home`), tabs: 1, headless: true, unused_seconds: expect.any(Number) },
      { name: "forum", url: expect.stringContaining(`${origin}/login`), tabs: 1, headless: true, unused_seconds: expect.any(Number) },
    ]);

    const browser = server.records().find((r) => r.name === "shop")!.browser!.pid;
    const closed = await server.call("session", { action: "close", session: "shop" });
    expect(closed.json).toMatchObject({ closed: ["shop"], sessions: [{ name: "forum" }] });
    expect(() => process.kill(browser, 0)).toThrow();
    const gone = await server.call("see", { session: "shop" });
    expect(gone.isError).toBe(true);
    expect(gone.texts[0]).toBe("see failed: Session shop has no page open now. Pass url to open one.");

    expect((await server.call("session", { action: "close" })).json).toMatchObject({ closed: ["forum"], sessions: [] });
    expect(server.records()).toEqual([]);
  }, 120_000);

  it("say that a click may have ordered when the page froze for 40 s after it, and it did once", async () => {
    orders = 0;
    const click = await server.call("act", {
      session: "shop",
      url: `${origin}/shop`,
      timeout_ms: 2_000,
      steps: [{ type: "click", selector: "#order" }],
    });
    expect(click.isError).toBe(true);
    expect(click.json).toMatchObject({ status: "error", error_code: "timeout_maybe_applied" });
    expect(click.json.error).toContain("it may have taken effect");
    expect(orders).toBe(1);
    // The next call waits for the page, which is still the same one.
    const look = await server.call("see", { session: "shop" });
    expect(look.json).toMatchObject({ status: "ok", url_final: `${origin}/shop` });
    await new Promise((r) => setTimeout(r, 1_000));
    expect(orders).toBe(1);
  }, 180_000);

  it("keep the page of a call that was cancelled, and the next one says so once", async () => {
    await server.call("see", { session: "shop", url: `${origin}/home` });
    const cancel = new AbortController();
    const typing = server.call(
      "act",
      {
        session: "shop",
        steps: [{ type: "fill", selector: "#note", value: "first" }, { type: "wait", ms: 20_000 }, { type: "fill", selector: "#note", value: "never" }],
      },
      cancel.signal,
    );
    typing.catch(() => undefined);
    await new Promise((r) => setTimeout(r, 2_000));
    cancel.abort("changed my mind");
    await expect(typing).rejects.toBeDefined();

    const next = await server.call("see", { session: "shop" });
    expect(title(next.json)).toBe("Home of nobody: first");
    expect(next.ms).toBeLessThan(15_000);
    expect(next.texts.at(-1)).toMatch(/^call_cancelled: The last act call in session shop was stopped before it had finished\./);
    const after = await server.call("see", { session: "shop" });
    expect(after.texts.join("\n")).not.toContain("call_cancelled");
  }, 120_000);

  it.skipIf(!POSIX)("say that the browser is gone, in the call that lost it and in the next", async () => {
    await server.call("see", { session: "shop", url: `${origin}/home` });
    const kill = (): void => void process.kill(-server.records()[0]!.browser!.pid, "SIGKILL");
    const waiting = server.call("act", { session: "shop", steps: [{ type: "wait", ms: 20_000 }] });
    await new Promise((r) => setTimeout(r, 1_500));
    kill();
    const lost = await waiting;
    expect(lost.isError).toBe(true);
    expect(lost.json).toMatchObject({ status: "error", error_code: "session_lost" });

    const without = await server.call("see", { session: "shop" });
    expect(without.isError).toBe(true);
    expect(without.texts[0]).toMatch(/^see failed: session_lost: .*Pass url to open one\.$/);
    const again = await server.call("see", { session: "shop", url: `${origin}/home` });
    expect(again.json).toMatchObject({ status: "ok" });
    expect(again.texts.at(-1)).toMatch(/^session_lost: The browser of session shop was gone/);

    // Between two calls.
    kill();
    await waitUntil(3_000, () => server.records().length === 0, "the session's end");
    const next = await server.call("see", { session: "shop", url: `${origin}/home` });
    expect(next.texts.at(-1)).toMatch(/^session_lost: /);
  }, 120_000);

  it("get a new tab in place of a page that did not answer twice in a row, with the sign-in kept", async () => {
    await server.call("act", { session: "shop", url: `${origin}/login?pw=1`, steps: [] });
    const stop = await server.call("act", {
      session: "shop",
      url: `${origin}/stuck`,
      steps: [{ type: "click", selector: "#stop" }, { type: "wait_for", selector: "#stop" }],
      timeout_ms: 2_000,
    });
    expect(stop.json).toMatchObject({ status: "error" });
    const stuck = await server.call("see", { session: "shop", timeout_ms: 2_000 });
    expect(stuck.isError).toBe(true);
    const next = await server.call("see", { session: "shop", url: `${origin}/home` });
    expect(next.json).toMatchObject({ status: "ok" });
    expect(title(next.json)).toBe("Home of ana");
    expect(next.texts.at(-1)).toMatch(/^tab_replaced: .* did not answer in 2 calls in a row/);
  }, 240_000);
});

describe("the page of a session, in this process", () => {
  beforeAll(() => void vi.stubEnv("PIXELCHECK_HOME", fs.mkdtempSync(path.join(workspace, "home-"))));
  afterEach(async () => void (await browserSessions().close("shop")));
  afterAll(async () => {
    await stopBrowserSessions(3_000);
    vi.unstubAllEnvs();
  });

  const look = async (extra: object = {}) =>
    JSON.parse(textOf((await seeTool.handler({ session: "shop", wait_for: "load", full_page: false, ...extra })).content[0]));

  it("is not asked for again by a call without a url, and is left without the call's script", async () => {
    await look({ url: `${origin}/home` });
    const before = homeHits;
    expect(await look()).toMatchObject({ status: "ok", url_final: `${origin}/home` });
    expect(homeHits).toBe(before);
    const measured = await browserSessions().run({ name: "shop", tool: "test" }, async ({ page }) => {
      await page.goto(`${origin}/home?later`);
      return page.evaluate(() => "__avPerf" in globalThis);
    });
    expect(measured).toBe(false);
  }, 60_000);

  it("is not Chromium's error page: a call after an address that did not open says so", async () => {
    // A port Chromium itself refuses, so that its own error page is what is shown.
    expect(await look({ url: "http://127.0.0.1:1/" })).toMatchObject({ status: "error" });
    expect(await look()).toMatchObject({ status: "error", error: expect.stringContaining("did not load, so there is no page to go on with. Pass url to open one.") });
    expect(await look({ url: `${origin}/home` })).toMatchObject({ status: "ok" });
  }, 60_000);

  it("has no more listeners after 200 calls, nor its context", async () => {
    const listeners = () =>
      browserSessions().run({ name: "shop", tool: "test" }, async ({ page, context }) =>
        [page, context].map((from) => {
          const counted = from as unknown as { eventNames(): string[]; listenerCount(event: string): number };
          return Object.fromEntries(counted.eventNames().map((e) => [e, counted.listenerCount(e)]).filter(([, n]) => n !== 0));
        }),
      );
    await look({ url: `${origin}/home` });
    const before = await listeners();
    for (let i = 0; i < 200; i++) expect(await look()).toMatchObject({ status: "ok" });
    expect(await listeners()).toEqual(before);
  }, 300_000);
});

describe("200 calls in one session", () => {
  /** Megabytes the server and its browsers hold. */
  function memory(root: number): number {
    const lines = execFileSync("ps", ["-A", "-o", "pid=,ppid=,rss="], { encoding: "utf-8", maxBuffer: 32 << 20 }).trim().split("\n");
    const processes = new Map(lines.map((l) => l.trim().split(/\s+/).map(Number)).map(([pid, parent, rss]) => [pid!, { parent: parent!, rss: rss! }]));
    const under = (pid: number): boolean => pid === root || (processes.has(pid) && pid !== 0 && under(processes.get(pid)!.parent));
    return [...processes].filter(([pid]) => under(pid)).reduce((sum, [, p]) => sum + p.rss, 0) / 1024;
  }

  it.skipIf(!POSIX)("add less than 100 MB", async () => {
    server = await startRealServer(fs.mkdtempSync(path.join(workspace, "home-")));
    try {
      const look = () => server.call("see", { session: "shop", wait_for: "load", full_page: false });
      await server.call("see", { session: "shop", url: `${origin}/home` });
      const before = memory(server.pid);
      for (let i = 0; i < 200; i++) expect((await look()).isError).toBe(false);
      const grown = memory(server.pid) - before;
      expect(grown).toBeLessThan(100);
    } finally {
      await server.close();
    }
  }, 300_000);
});
