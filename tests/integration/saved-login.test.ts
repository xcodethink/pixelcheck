/**
 * The `profile` of a session: a sign-in outlives the browser, the server and
 * a hard kill of either once it is on disk; the reply says when that is; and
 * the password is in no reply, log or file. Real MCP server (dist/, so
 * `npm run build` first) with real Chromium. macOS and Linux only: the
 * browsers are killed by their process groups.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startRealServer, waitUntil, type RealServer, type Reply } from "../helpers/real-server.js";

const POSIX = process.platform !== "win32";
/** Reads differently in each of the encodings it is looked for in. */
const PASSWORD = 'Wd7 "k\\q&é+9';

let site: http.Server;
let origin: string;
let workspace: string;
let home: string;
let posted = "";
let servers: RealServer[] = [];

const LOGIN = `<!doctype html><title>Log in</title>
  <script>localStorage.setItem("visits", "1")</script>
  <form method="post" action="/login"><input id="user" name="user"><input id="pw" name="pw" type="password"><button id="go">Log in</button></form>`;
/** Says which of the two parts of the sign-in the browser has: the cookie, and the token the page keeps itself. */
const home_ = (cookie: boolean, first: boolean): string => `<!doctype html><title>Home</title>
  <script>${first ? 'localStorage.setItem("token", "t-1")' : ""}</script>
  <p id="cookie">cookie: ${cookie ? "yes" : "no"}</p><p>token: <span id="token"></span></p>
  <script>document.getElementById("token").textContent = localStorage.getItem("token") ? "yes" : "no"</script>`;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "saved-login-"));
  site = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        posted = new URLSearchParams(body).get("pw") ?? "";
        res.writeHead(303, { "set-cookie": ["user=ana; Path=/; Max-Age=86400", "visit=1; Path=/"], location: "/home?signed-in" }).end();
      });
      return;
    }
    if (req.url === "/login") res.end(LOGIN);
    else res.end(home_(/user=ana/.test(req.headers.cookie ?? ""), req.url === "/home?signed-in"));
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => {
  servers = [];
  home = fs.mkdtempSync(path.join(workspace, "home-"));
});
afterEach(async () => void (await Promise.all(servers.map((s) => s.close()))));

async function start(): Promise<RealServer> {
  const server = await startRealServer(home);
  servers.push(server);
  return server;
}

/** The settings each opening of the browser gives. */
const saved = (): object => ({ session: "shop", profile: "shop-test", sites: [new URL(origin).host] });

const signIn = (server: RealServer, { afterMs = 0, ...extra }: { afterMs?: number; diagnostics?: string } = {}): Promise<Reply> =>
  server.call("act", {
    ...saved(),
    url: `${origin}/login`,
    steps: [
      { type: "wait", ms: afterMs },
      { type: "fill", selector: "#user", value: "ana" },
      { type: "fill", selector: "#pw", value: PASSWORD },
      { type: "click", selector: "#go" },
    ],
    ...extra,
  });

async function signedInBy(server: RealServer): Promise<{ cookie: boolean; token: boolean; reply: Reply }> {
  const reply = await server.call("see", { ...saved(), url: `${origin}/home`, wait_for: "load" });
  expect(reply.json).toMatchObject({ status: "ok" });
  const text = String(reply.json.dom.text_excerpt);
  return { cookie: text.includes("cookie: yes"), token: /token:\s*yes/.test(text), reply };
}

const browserOf = (server: RealServer): number => server.records()[0]!.browser!.pid;
const notice = (reply: Reply, code: string): string | undefined => reply.texts.slice(1).find((t) => t.startsWith(`${code}: `));

describe.skipIf(!POSIX)("a sign-in kept in a profile", () => {
  it("is still there 35 seconds later, when the server is killed and another one opens the profile", async () => {
    const first = await start();
    const reply = await signIn(first);
    expect(reply.json).toMatchObject({ status: "ok", url_final: `${origin}/home?signed-in` });
    await new Promise((r) => setTimeout(r, 35_000));
    first.kill();
    const { cookie } = await signedInBy(await start());
    expect(cookie).toBe(true);
  }, 120_000);

  it("is there after the browser is killed once a reply has said that it is saved, and is not before", async () => {
    const server = await start();
    // Long after the page's first write, which is due at 5 seconds and can be late on a busy machine.
    const reply = await signIn(server, { afterMs: 10_000 });
    const seconds = Number(/saved in about (\d+) s, or at once when the session is closed/.exec(notice(reply, "login_not_saved_yet") ?? "")![1]);
    // The page stored its token in the minute after its first write, so that is written last.
    // Longer than a cookie takes, which is 32 seconds.
    expect(seconds).toBeGreaterThan(35);
    expect(seconds).toBeLessThanOrEqual(62);
    expect(notice(reply, "login_not_kept")).toMatch(/^login_not_kept: 1 cookie has no expiry date, so it is not saved/);

    process.kill(-browserOf(server), "SIGKILL");
    await waitUntil(5_000, () => server.records().length === 0, "the session's end");
    const lost = await signedInBy(server);
    expect(notice(lost.reply, "session_lost")).toContain("its sign-ins are kept in the profile shop-test, except any from its last minute.");
    expect(lost).toMatchObject({ cookie: false, token: false });

    await signIn(server, { afterMs: 6_000 });
    const { json: list } = await server.call("session", { action: "list" });
    expect(list.sessions[0]).toMatchObject({ profile: "shop-test", sites: [new URL(origin).host], saved_in_seconds: expect.any(Number) });
    await new Promise((r) => setTimeout(r, list.sessions[0].saved_in_seconds * 1000));
    const later = await server.call("see", { session: "shop", wait_for: "load" });
    expect(notice(later, "login_saved")).toBe("login_saved: The changed cookies and page storage are saved in the profile shop-test.");
    expect(notice(await server.call("see", { session: "shop", wait_for: "load" }), "login_saved")).toBeUndefined();
    process.kill(-browserOf(server), "SIGKILL");
    await waitUntil(5_000, () => server.records().length === 0, "the session's end");
    expect(await signedInBy(server)).toMatchObject({ cookie: true, token: true });
  }, 240_000);

  it("is there at once when the session is closed, and gone when the profile is forgotten", async () => {
    const server = await start();
    await signIn(server);
    const busy = await server.call("session", { action: "forget", profile: "shop-test" });
    expect(busy.isError).toBe(true);
    expect(busy.texts[0]).toBe(
      "session failed: profile_busy: The saved profile shop-test is in use by session shop. Close that session first, then forget the profile.",
    );
    expect((await server.call("session", { action: "close" })).json).toMatchObject({ closed: ["shop"], saved_profiles: ["shop-test"] });
    // By another server, which finds it on disk.
    const next = await start();
    expect(await signedInBy(next)).toMatchObject({ cookie: true, token: true });
    await next.call("session", { action: "close" });

    const forgotten = await next.call("session", { action: "forget", profile: "shop-test" });
    expect(forgotten.json).toMatchObject({ forgotten: "shop-test", sessions: [], saved_profiles: [] });
    expect(fs.existsSync(path.join(home, "profiles", "shop-test"))).toBe(false);
    expect(await signedInBy(next)).toMatchObject({ cookie: false, token: false });
  }, 120_000);

  it("leaves its password in no reply, no log and no file, and no video or network recording", async () => {
    const server = await start();
    const replies: Reply[] = [];
    replies.push(await signIn(server, { diagnostics: "full" }));
    expect(posted).toBe(PASSWORD);
    // On the form itself, and in a step that fails after it was filled.
    replies.push(
      await server.call("act", {
        session: "shop",
        url: `${origin}/login`,
        diagnostics: "full",
        steps: [{ type: "fill", selector: "#pw", value: PASSWORD }, { type: "screenshot", label: "form" }, { type: "click", selector: "#none", timeout_ms: 500 }],
      }),
    );
    replies.push(await server.call("see", { session: "shop", diagnostics: "full" }));
    replies.push(await server.call("session", { action: "list" }));
    await server.call("session", { action: "close" });
    await server.close();

    const bytes = Buffer.from(PASSWORD);
    // Base64 reads differently at each of three offsets; the ends depend on what is next to it.
    const base64 = [0, 1, 2].map((pad) => Buffer.concat([Buffer.alloc(pad), bytes]).toString("base64").slice(pad === 0 ? 0 : 4, -4));
    const forms = [
      PASSWORD,
      JSON.stringify(PASSWORD).slice(1, -1),
      JSON.stringify(JSON.stringify(PASSWORD)).slice(3, -3),
      encodeURIComponent(PASSWORD),
      new URLSearchParams({ p: PASSWORD }).toString().slice(2),
      ...base64,
    ];
    const found: string[] = [];
    const look = (where: string, content: Buffer): void => {
      for (const form of forms) if (content.includes(form)) found.push(`${where}: ${form}`);
    };
    replies.forEach((r, i) => look(`reply ${i}`, Buffer.from(r.texts.join("\n"))));
    look("log", Buffer.from(server.log()));
    const files = fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    for (const f of files) look(path.join(f.parentPath, f.name), fs.readFileSync(path.join(f.parentPath, f.name)));
    expect(found).toEqual([]);
    expect(files.length).toBeGreaterThan(20);
    expect(files.filter((f) => /\.(webm|mp4|har|zip)$/.test(f.name))).toEqual([]);
  }, 120_000);
});
