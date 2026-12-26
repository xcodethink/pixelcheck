/**
 * A walk through a site and its export, over MCP with real Chromium: which
 * page has which level, the calls without their values, no password and no
 * token in any file, and nothing of what a person did in the browser between
 * two calls. Real MCP server (dist/, so `npm run build` first); the person is
 * tests/fixtures/handoff/person.mjs. The rules are in tests/evidence.test.ts.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { filesIn, findSecret, PASSWORD } from "../helpers/find-secret.js";
import { startRealServer, type RealServer } from "../helpers/real-server.js";

const TOKEN = "tok-93f1c2a7d4";
const PERSON = pathToFileURL(path.resolve("tests/fixtures/handoff/person.mjs")).href;
const POSIX = process.platform !== "win32";

let site: http.Server;
let origin: string;
let workspace: string;
let home: string;
let project: string;
let server: RealServer | undefined;

const page = (title: string, body: string): string => `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`;
const PAGES: Record<string, string> = {
  "/": page("Home", '<a href="/shop">Shop</a> <a href="/reports">Reports</a> <a href="/team#lead">Our team</a> <a href="/admin">Admin</a> <a href="https://social.example/shop">Follow us</a>'),
  "/login": page("Sign in", '<form method="post" action="/login"><input id="user" name="user"><input id="pw" name="pw" type="password"><button id="go">Sign in</button></form>'),
  "/shop": page(
    "Shop",
    `<input id="note"><button id="add">Add</button><p id="cart"></p>
     <script>document.querySelector("#add").onclick = async () => {
       const answer = await fetch("/api/orders/1048277310?draft=1", { method: "POST", headers: { "content-type": "application/json" },
         body: JSON.stringify({ sku: "A1", note: document.querySelector("#note").value }) });
       document.querySelector("#cart").innerHTML = "<b id=ok>" + (await answer.json()).items.length + " in the cart</b>";
     }</script>`,
  ),
  "/private-notes": page("Notes of a person", "<p>not for the AI</p>"),
};

beforeAll(async () => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "evidence-real-")));
  site = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://site");
    const signedIn = (req.headers.cookie ?? "").includes("user=ana");
    if (pathname === "/login" && req.method === "POST") {
      req.resume().on("end", () => res.writeHead(303, { "set-cookie": "user=ana; Path=/", location: `/account?token=${TOKEN}` }).end());
    } else if (pathname === "/account" || pathname === "/admin") {
      if (!signedIn || pathname === "/admin") return void res.writeHead(302, { location: "/login" }).end();
      res.setHeader("content-type", "text/html");
      res.end(page("Account", `<p id="hello">Hello ana</p><script>fetch("/api/me?key=${TOKEN}")</script>`));
    } else if (pathname.startsWith("/api/")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(pathname === "/api/me" ? { user: { email: "ana@shop.example" }, access_token: TOKEN } : { id: 1048277310, items: [{ sku: "A1", price: 12 }] }));
    } else {
      res.writeHead(PAGES[pathname] ? 200 : 404, { "content-type": "text/html" }).end(PAGES[pathname] ?? page("Not found", ""));
    }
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
  server = undefined;
  home = fs.mkdtempSync(path.join(workspace, "home-"));
  project = fs.mkdtempSync(path.join(workspace, "project-"));
});
afterEach(async () => void (await server?.close()));

const SIGN_IN = (): Record<string, unknown> => ({
  session: "walk",
  url: `${origin}/login`,
  steps: [
    { type: "fill", selector: "#user", value: "ana" },
    { type: "fill", selector: "#pw", value: PASSWORD },
    { type: "click", selector: "#go" },
    { type: "wait_for", selector: "#hello" },
  ],
});

interface Exported {
  folder: string;
  data: {
    pages: Array<{ address: string; level: string; screenshots: string[]; steps: string[]; not_covered?: { reason: string } }>;
    network_calls: Array<Record<string, unknown>>;
    interruptions: string[];
  };
  text: string;
}

async function exported(args: object = {}): Promise<Exported> {
  const reply = await server!.call("session", { action: "export", session: "walk", ...args });
  expect(reply.isError, reply.texts.join("\n")).toBe(false);
  const { folder } = reply.json.exported;
  return { folder, data: JSON.parse(fs.readFileSync(path.join(folder, "evidence.json"), "utf8")), text: fs.readFileSync(path.join(folder, "evidence.md"), "utf8") };
}

describe("the export of a walk", () => {
  it("gives each page the level the walk reached, lists what was not covered, and holds no value and no secret", async () => {
    server = await startRealServer(home, {}, project);
    const { call } = server;
    await call("see", { session: "walk", url: `${origin}/` });
    await call("see", { session: "walk", url: `${origin}/admin` });
    await call("see", { session: "walk", url: `${origin}/gone` });
    const signedIn = await call("act", SIGN_IN());
    expect(signedIn.json).toMatchObject({ status: "ok" });
    const bought = await call("act", {
      session: "walk",
      url: `${origin}/shop`,
      steps: [{ type: "fill", selector: "#note", value: "leave it at the door" }, { type: "click", selector: "#add" }, { type: "wait_for", selector: "#ok" }],
    });
    expect(bought.json).toMatchObject({ status: "ok" });
    await call("session", { action: "close", session: "walk" });

    const { folder, data, text } = await exported({ folder: "docs/walk" });
    expect(folder).toBe(path.join(project, "docs", "walk"));
    const levels = Object.fromEntries(data.pages.map((p) => [p.address.replace(origin, ""), [p.level, p.not_covered?.reason]]));
    expect(levels).toEqual({
      "/": ["seen", undefined],
      "/admin": ["tried", "needs_sign_in"],
      "/login": ["checked", undefined],
      "/gone": ["tried", "failed"],
      "/account?token=[redacted]": ["seen", undefined],
      "/shop": ["checked", undefined],
      // The two nobody could reach.
      "/reports": ["found", "not_reached"],
      "/team": ["found", "not_reached"],
    });
    for (const p of data.pages.filter((x) => x.level === "seen" || x.level === "checked")) {
      expect(p.screenshots.length, p.address).toBeGreaterThan(0);
      for (const file of p.screenshots) expect(fs.readFileSync(path.join(folder, file)).subarray(1, 4).toString()).toBe("PNG");
    }
    expect(data.network_calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: "POST", address: `${origin}/login`, status: 303, sends: ["pw", "user"] }),
        expect.objectContaining({ method: "GET", address: `${origin}/api/me`, status: 200, query: ["key"], returns: ["access_token", "user.email"] }),
        expect.objectContaining({ method: "POST", address: `${origin}/api/orders/{id}`, status: 200, query: ["draft"], sends: ["note", "sku"], returns: ["id", "items[].price", "items[].sku"] }),
      ]),
    );
    for (const secret of [PASSWORD, TOKEN]) expect(findSecret(secret, {}, folder), secret).toEqual([]);
    for (const value of ["leave it at the door", "ana@shop.example", "1048277310"]) expect(findSecret(value, {}, folder), value).toEqual([]);
    expect(text).toContain("Our team");

    const again = await call("session", { action: "export", session: "walk", folder: "docs/walk" });
    expect(again.isError).toBe(true);
    expect(again.texts.join("\n")).toContain("it is already there");
  }, 90_000);

  it.skipIf(!POSIX)("has nothing of what a person did in the browser between two calls", async () => {
    const portFile = `${home}.port`;
    server = await startRealServer(home, { NODE_OPTIONS: `--import=${PERSON}`, PERSON_PORT_FILE: portFile, PERSON_HIDES_WINDOW: "1", DISPLAY: process.env.DISPLAY ?? ":none" }, project);
    const { call } = server;
    const person = async (action: string, args: object = {}): Promise<void> => {
      const res = await fetch(`http://127.0.0.1:${fs.readFileSync(portFile, "utf-8")}/`, { method: "POST", body: JSON.stringify({ action, ...args }) });
      if (!res.ok) throw new Error(`the person could not ${action}: ${await res.text()}`);
    };
    await call("see", { session: "walk", url: `${origin}/login`, headless: false });
    expect((await call("handoff", { session: "walk" })).json).toMatchObject({ status: "with_person" });
    await person("type", { into: "#user", text: "ana" });
    await person("type", { into: "#pw", text: PASSWORD });
    await person("click", { on: "#go" });
    await person("goto", { url: `${origin}/private-notes` });
    // What is recorded can be exported meanwhile.
    const during = await exported();
    expect(during.data.pages.map((p) => p.address)).toEqual([`${origin}/login`]);
    await person("goto", { url: `${origin}/shop` });
    await person("done");
    expect((await call("wait_for_human", { session: "walk" })).json).toMatchObject({ status: "done" });
    expect((await call("see", { session: "walk" })).json).toMatchObject({ url_final: `${origin}/shop` });

    const { folder, data, text } = await exported();
    expect(data.pages.map((p) => [p.address, p.level])).toEqual([
      [`${origin}/login`, "seen"],
      [`${origin}/shop`, "seen"],
    ]);
    expect(data.network_calls).toEqual([]);
    expect(data.interruptions).toEqual(["Before s2: A person had the browser. What they did in it is not recorded."]);
    expect(text).toContain("A person had the browser");
    for (const theirs of [PASSWORD, "private-notes", "Notes of a person", TOKEN]) expect(findSecret(theirs, {}, folder), theirs).toEqual([]);
    expect(filesIn(folder).some((f) => f.endsWith("s2.png"))).toBe(true);
  }, 90_000);
});
