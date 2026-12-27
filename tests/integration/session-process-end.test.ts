/**
 * No browser session outlives its server, however the server ends: its
 * client closes the connection or is killed, a signal stops it, or it is
 * killed outright; and two servers do not share a saved profile.
 *
 * Real MCP server (dist/, so `npm run build` first) and real Chromium. The
 * sessions are opened without a tool, by tests/fixtures/session/server.mjs:
 * what is tested here is the process. macOS and Linux only: the browsers are
 * watched by their pids.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Writable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { SessionRecord } from "../../src/core/session/records.js";

const SERVER = path.resolve("tests/fixtures/session/server.mjs");
const POSIX = process.platform !== "win32";
/** CI machines are several times slower than a developer's. */
const SLOW = process.env.CI ? 5 : 1;
const KILLS = 10;

let workspace: string;
let home: string;
let site: http.Server;
let origin: string;
let slowHits = 0;
const started: ChildProcess[] = [];
/** Their process groups, in case a test fails and leaves one. */
const browsers: number[] = [];

beforeAll(async () => {
  if (!POSIX) return;
  if (!fs.existsSync(path.resolve("dist/mcp/server.js"))) {
    throw new Error("Missing dist/mcp/server.js. Run `npm run build` before this test.");
  }
  site = http.createServer((req, res) => {
    if (req.url === "/slow") {
      slowHits++;
      return;
    }
    if (req.url === "/in") res.setHeader("set-cookie", "user=ana; Max-Age=86400; Path=/");
    res.setHeader("content-type", "text/html");
    res.end("<!doctype html><title>Page</title><h1>Page</h1>");
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-process-end-")));
});

afterAll(async () => {
  if (!POSIX) return;
  for (const child of started) child.kill("SIGKILL");
  for (const pgid of browsers.filter(groupAlive)) process.kill(-pgid, "SIGKILL");
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => {
  if (!POSIX) return;
  home = fs.mkdtempSync(path.join(workspace, "case-"));
  fs.mkdirSync(path.join(home, "tmp"));
});

const environment = (): NodeJS.ProcessEnv => ({
  ...process.env,
  PIXELCHECK_HOME: path.join(home, "data"),
  TMPDIR: path.join(home, "tmp"),
  PIXELCHECK_LOG_LEVEL: "error",
});

interface Answer {
  id?: number;
  ready?: boolean;
  value?: { url: string; cookie?: string; notices?: string[] };
  error?: { name: string; code?: string; message: string };
}

interface Server {
  child: ChildProcess;
  ask: (action: "visit" | "read", message: object) => Promise<Answer>;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>;
}

let nextId = 1;

async function startServer(): Promise<Server> {
  const child = spawn(process.execPath, [SERVER], { stdio: ["pipe", "pipe", "ignore", "ipc"], env: environment() });
  started.push(child);
  child.stdout!.resume();
  child.stdin!.on("error", () => undefined);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal, at: Date.now() })),
  );
  const answer = (match: (a: Answer) => boolean): Promise<Answer> =>
    new Promise((resolve) => {
      const listen = (a: Answer): void => {
        if (!match(a)) return;
        child.off("message", listen);
        resolve(a);
      };
      child.on("message", listen);
    });
  await answer((a) => a.ready === true);
  return {
    child,
    exited,
    ask: (action, message) => {
      const id = nextId++;
      const answered = answer((a) => a.id === id);
      child.send({ id, do: action, ...message });
      return answered;
    },
  };
}

const records = (): SessionRecord[] => {
  const dir = path.join(home, "data", "run");
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .flatMap((n) => {
      try {
        return [JSON.parse(fs.readFileSync(path.join(dir, n), "utf-8")) as SessionRecord];
      } catch (err) {
        // Deleted since the folder was listed, which is what these tests wait for.
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
      }
    });
};

/** Whether any process of the group `pgid` is left. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(ms: number, done: () => boolean, what: string, state?: () => unknown): Promise<number> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) {
      throw new Error(`${what}: not within ${ms} ms${state ? `, but: ${JSON.stringify(state(), null, 1)}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  return Date.now() - start;
}

/** A server with one open session, and that session's browser. */
async function withSession(options?: object): Promise<{ server: Server; browser: number }> {
  const server = await startServer();
  const answer = await server.ask("visit", { name: "shop", url: `${origin}/in`, options });
  expect(answer.error).toBeUndefined();
  const browser = records().find((r) => r.owner.pid === server.child.pid)!.browser!.pid;
  expect(groupAlive(browser)).toBe(true);
  browsers.push(browser);
  return { server, browser };
}

const leftOver = () => ({ records: records().length, folders: fs.readdirSync(path.join(home, "tmp")) });

/** What is left in detail, for the message of a test that fails on it. */
const leftOverInDetail = () => ({
  records: records(),
  files: (fs.readdirSync(path.join(home, "tmp"), { recursive: true }) as string[]).slice(0, 60),
});

describe.skipIf(!POSIX)("a server with an open session", () => {
  it("ends soon after its idle client closes the connection, with nothing left", async () => {
    const { server, browser } = await withSession();
    const closedAt = Date.now();
    server.child.stdin!.end();
    const exit = await server.exited;
    expect(exit).toMatchObject({ code: 0, signal: null });
    expect(exit.at - closedAt).toBeLessThan(100 * SLOW);
    await waitUntil(500 * SLOW, () => !groupAlive(browser), "the browser to be gone");
    expect(leftOver()).toEqual({ records: 0, folders: [] });
  }, 60_000);

  it("ends within a second while a call is running in the session", async () => {
    const { server, browser } = await withSession();
    const before = slowHits;
    void server.ask("visit", { name: "shop", url: `${origin}/slow` });
    await waitUntil(10_000, () => slowHits > before, "the page to be asked for");
    const closedAt = Date.now();
    server.child.stdin!.end();
    const exit = await server.exited;
    expect(exit.code).toBe(0);
    expect(exit.at - closedAt).toBeLessThan(1_000 * SLOW);
    await waitUntil(500 * SLOW, () => !groupAlive(browser), "the browser to be gone");
    expect(leftOver()).toEqual({ records: 0, folders: [] });
  }, 60_000);

  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    it(`ends within the time a client gives it after ${signal}, with nothing left`, async () => {
      const { server, browser } = await withSession();
      const sentAt = Date.now();
      server.child.kill(signal);
      const exit = await server.exited;
      expect(exit).toMatchObject({ code, signal: null });
      expect(exit.at - sentAt).toBeLessThan(450 * SLOW);
      await waitUntil(500 * SLOW, () => !groupAlive(browser), "the browser to be gone");
      expect(leftOver()).toEqual({ records: 0, folders: [] });
    }, 60_000);
  }

  it("ends in time also when the browser hangs", async () => {
    const { server, browser } = await withSession();
    process.kill(-browser, "SIGSTOP");
    const sentAt = Date.now();
    server.child.kill("SIGTERM");
    const exit = await server.exited;
    expect(exit.code).toBe(143);
    expect(exit.at - sentAt).toBeLessThan(500 * SLOW);
    await waitUntil(500 * SLOW, () => !groupAlive(browser), "the browser to be gone");
    expect(leftOver()).toEqual({ records: 0, folders: [] });
  }, 60_000);
});

describe.skipIf(!POSIX)("a client that is killed", () => {
  /** A client that starts the server; this test keeps the other end of the server's stdin. */
  const CLIENT = `
    const child = require("node:child_process").spawn(process.execPath, [process.argv[1]], { stdio: [3, "ignore", "ignore", "ipc"] });
    child.on("message", (m) => m.ready ? child.send({ id: 1, do: "visit", name: "shop", url: process.argv[2] }) : process.stdout.write(child.pid + "\\n"));
  `;

  it("takes the server and the session's browser with it within three seconds", async () => {
    const client = spawn(process.execPath, ["-e", CLIENT, SERVER, `${origin}/in`], {
      stdio: ["ignore", "pipe", "ignore", "pipe"],
      env: environment(),
    });
    started.push(client);
    let out = "";
    client.stdout!.on("data", (d) => (out += d));
    await waitUntil(30_000, () => out.includes("\n"), "the client to have a session");
    const serverPid = Number(out);
    const browser = records()[0]!.browser!.pid;
    browsers.push(browser);
    const running = () => {
      const list = execFileSync("ps", ["-A", "-o", "pid="], { encoding: "utf8" });
      return list.split("\n").some((l) => Number(l) === serverPid) || groupAlive(browser);
    };
    expect(running()).toBe(true);
    client.kill("SIGKILL");
    await waitUntil(3_000 * SLOW, () => !running(), "the server and the browser to be gone");
    (client.stdio[3] as Writable).destroy();
    expect(leftOver()).toEqual({ records: 0, folders: [] });
  }, 60_000);
});

describe.skipIf(!POSIX)("a server that is killed", () => {
  it(`leaves no browser running, ${KILLS} times out of ${KILLS}`, async () => {
    const killed: number[] = [];
    for (let i = 0; i < KILLS; i++) {
      const { server, browser } = await withSession();
      killed.push(browser);
      server.child.kill("SIGKILL");
      await server.exited;
    }
    await new Promise((r) => setTimeout(r, 3_000));
    expect(killed.filter(groupAlive)).toEqual([]);
    // What it could not delete itself, the next server does.
    await startServer();
    const nothingLeft = () => leftOver().records === 0 && leftOver().folders.length === 0;
    await waitUntil(3_000 * SLOW, nothingLeft, "the files to be deleted", leftOverInDetail);
  }, 180_000);

  it("leaves a browser that hangs to the next server, which ends it within two seconds of its start", async () => {
    const { server, browser } = await withSession();
    process.kill(-browser, "SIGSTOP");
    server.child.kill("SIGKILL");
    await server.exited;
    await new Promise((r) => setTimeout(r, 300));
    expect(groupAlive(browser)).toBe(true);
    await startServer();
    await waitUntil(2_000 * SLOW, () => !groupAlive(browser), "the hung browser to be gone");
    await waitUntil(1_000 * SLOW, () => records().length === 0, "its record to be removed");
  }, 60_000);
});

describe.skipIf(!POSIX)("two servers and one saved profile", () => {
  const saved = { profile: "work", sites: ["127.0.0.1"] };

  it("the second is told who has it, within a second and without a browser of its own", async () => {
    const { server: first } = await withSession(saved);
    const second = await startServer();
    const start = Date.now();
    const refused = await second.ask("visit", { name: "mine", url: `${origin}/`, options: saved });
    expect(refused.error).toMatchObject({ code: "profile_busy" });
    expect(refused.error!.message).toContain(`session shop of another PixelCheck process (${first.child.pid})`);
    expect(Date.now() - start).toBeLessThan(1_000 * SLOW);
    const children = execFileSync("ps", ["-A", "-o", "ppid=,args="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    expect(children.split("\n").filter((l) => Number(l.trim().split(/\s+/)[0]) === second.child.pid && /chrom|headless_shell/i.test(l))).toEqual([]);

    // Once the first has ended, its sign-in is there for the second.
    first.child.stdin!.end();
    await first.exited;
    const answer = await second.ask("visit", { name: "mine", url: `${origin}/`, options: saved });
    expect(answer.error).toBeUndefined();
    expect((await second.ask("read", { name: "mine" })).value!.cookie).toBe("user=ana");
  }, 60_000);
});
