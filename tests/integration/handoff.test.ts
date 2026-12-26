/**
 * A browser window handed to a person and taken back: they sign in, and the
 * AI goes on signed in; what they typed is in no reply, log or file; a session
 * without a window gets one; the tabs they opened stay theirs.
 *
 * Real MCP server (dist/, so `npm run build` first) with real Chromium, and a
 * stand-in for the person inside the server's process
 * (tests/fixtures/handoff/person.mjs). The first three use a real window
 * where the machine has a screen; on Linux without one, and in the others,
 * the browser runs without it, and everything else is the same.
 * The rules without a browser are in tests/handoff.test.ts.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { filesIn, findSecret, PASSWORD } from "../helpers/find-secret.js";
import { running } from "../helpers/processes.js";
import { startRealServer, waitUntil, type RealServer, type Reply } from "../helpers/real-server.js";

const POSIX = process.platform !== "win32";
const SCREEN = process.platform !== "linux" || Boolean(process.env.DISPLAY ?? process.env.WAYLAND_DISPLAY);
const PERSON = pathToFileURL(path.resolve("tests/fixtures/handoff/person.mjs")).href;

let site: http.Server;
let origin: string;
let workspace: string;
let home: string;
let posted: string[];
let server: RealServer | undefined;
let portFile: string;

const page = (title: string, body: string): string => `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-real-"));
  site = http.createServer((req, res) => {
    const cookies = req.headers.cookie ?? "";
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        posted.push(new URLSearchParams(body).get("pw") ?? "");
        res.writeHead(303, { "set-cookie": ["user=ana; Path=/; Max-Age=86400", "visit=1; Path=/"], location: "/account" }).end();
      });
    } else if (req.url === "/login") {
      res.end(page("Log in", '<form method="post" action="/login"><input id="user" name="user"><input id="pw" name="pw" type="password"><button id="go">Log in</button></form>'));
    } else if (req.url === "/captcha" && !cookies.includes("human=1")) {
      res.writeHead(403).end(
        page(
          "One more step",
          `<p>Please verify you are a human</p><div class="g-recaptcha" style="width:304px;height:78px">box</div>
           <button id="solve" onclick="document.cookie = 'human=1'; location.reload()">I am</button>`,
        ),
      );
    } else {
      const state = `<p>${/user=ana/.test(cookies) ? "Signed in as ana" : "Signed out"}, ${/visit=1/.test(cookies) ? "same visit" : "new visit"}</p>`;
      res.end(
        page(
          "Account",
          `${state}<input id="new" type="password"><button id="ask" onclick="this.textContent = confirm('Sure?') ? 'Confirmed' : 'Not confirmed'">Delete</button>
           <a id="tab" href="/account?tab" target="_blank">New tab</a>
           <script>if (location.search === "?back") fetch("/stats")</script>`,
        ),
      );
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
  posted = [];
  server = undefined;
  home = fs.mkdtempSync(path.join(workspace, "home-"));
  portFile = `${home}.port`;
});
afterEach(async () => void (await server?.close()));

async function start({ window }: { window: boolean }): Promise<RealServer> {
  const hidden = !window || !SCREEN;
  server = await startRealServer(home, {
    NODE_OPTIONS: `--import=${PERSON}`,
    PERSON_PORT_FILE: portFile,
    LOG_LEVEL: "trace",
    // The server is not to notice that there is no screen.
    ...(hidden ? { PERSON_HIDES_WINDOW: "1", DISPLAY: process.env.DISPLAY ?? ":none" } : {}),
  });
  return server;
}

/** Have the person do something. */
async function person(action: string, args: object = {}): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${fs.readFileSync(portFile, "utf-8")}/`, { method: "POST", body: JSON.stringify({ action, ...args }) });
  const text = await res.text();
  if (!res.ok) throw new Error(`the person could not ${action}: ${text}`);
  return JSON.parse(text);
}

const SAVED = (): object => ({ session: "shop", profile: "shop-test", sites: [new URL(origin).host] });
const text = (reply: Reply): string => String(reply.json?.dom?.text_excerpt);
const wait = (): Promise<Reply> => server!.call("wait_for_human", { session: "shop" });

describe.skipIf(!POSIX)("a browser handed to a person", () => {
  it("they sign in, the AI goes on signed in, and what they typed is in no reply, log or file", async () => {
    const { call, log, close } = await start({ window: true });
    const replies: Reply[] = [];
    const say = async (reply: Promise<Reply>): Promise<Reply> => {
      replies.push(await reply);
      return replies.at(-1)!;
    };
    await say(call("see", { ...SAVED(), headless: false, url: `${origin}/login`, diagnostics: "full" }));

    const handed = await say(call("handoff", { session: "shop" }));
    expect(handed.isError).toBe(false);
    expect(handed.json).toMatchObject({ session: "shop", status: "with_person", seconds_left: 900 });
    for (const said of ['press Done in its tab "PixelCheck: press Done here"', "the window closes when your conversation ends", `Only these sites open in it: ${new URL(origin).host}.`]) {
      expect(handed.json.message).toContain(said);
    }
    const looks = await person("look");
    expect(looks.askedForWindow).toBe(true);
    if (SCREEN) expect(looks.agent).not.toContain("Headless");
    expect(looks.tabs.map((t: { title: string }) => t.title)).toEqual(["Log in", "PixelCheck: press Done here"]);

    const written = filesIn(home).filter((f) => !f.includes(`${path.sep}profiles${path.sep}`));
    const waiting = say(wait());
    await person("type", { into: "#user", text: "ana" });
    await person("type", { into: "#pw", text: PASSWORD });
    for (const [tool, args] of [["see", {}], ["act", { steps: [{ type: "screenshot", label: "x" }] }], ["session", { action: "close" }]] as const) {
      const refused = await say(call(tool, { session: "shop", ...args }));
      expect(refused.isError).toBe(true);
      expect(refused.texts.join("\n")).toContain("A person has the browser of session shop");
    }
    const { json: list } = await say(call("session", { action: "list" }));
    expect(list.sessions).toMatchObject([{ name: "shop", url: null, tabs: 1, busy_with: "a person" }]);
    await person("click", { on: "#go" });
    await waitUntil(5_000, () => posted.length > 0, "the sign-in");
    expect(posted).toEqual([PASSWORD]);
    // Typed and never sent: the AI will look at the page it is on.
    await person("type", { into: "#new", text: PASSWORD });
    expect(filesIn(home).filter((f) => !f.includes(`${path.sep}profiles${path.sep}`))).toEqual(written);

    await person("done");
    expect((await waiting).json).toEqual({
      schema_version: expect.any(String),
      session: "shop",
      status: "done",
      message: "The person is done, and the browser is yours again. Look at the page with see before you go on.",
    });
    const seen = await say(call("see", { session: "shop", diagnostics: "full" }));
    expect(seen.json).toMatchObject({ status: "ok", url_final: `${origin}/account` });
    expect(text(seen)).toContain("Signed in as ana, same visit");
    const next = await say(call("act", { session: "shop", url: `${origin}/account?next`, diagnostics: "full", steps: [{ type: "screenshot", label: "y" }] }));
    expect(text(next)).toContain("Signed in as ana");
    await say(call("session", { action: "close" }));
    // Nor is it lost when a later session has no window.
    const later = await say(call("see", { ...SAVED(), url: `${origin}/account` }));
    expect(text(later)).toContain("Signed in as ana, new visit");
    await say(call("session", { action: "close" }));
    await close();

    const texts = { replies: replies.flatMap((r) => r.texts).join("\n"), log: log() };
    expect(findSecret(PASSWORD, texts, home)).toEqual([]);
    // It is a search that finds what is there.
    expect(findSecret("Signed in as ana", texts, home).length).toBeGreaterThan(0);
  }, 120_000);

  it("a session without a window is opened again with one, still signed in, and stays usable", async () => {
    const { call } = await start({ window: true });
    await call("act", {
      ...SAVED(),
      url: `${origin}/login`,
      steps: [{ type: "fill", selector: "#user", value: "ana" }, { type: "click", selector: "#go" }],
    });
    expect((await person("look")).askedForWindow).toBe(false);
    const handed = await call("handoff", { session: "shop" });
    expect(handed.json).toMatchObject({ status: "with_person" });
    expect(handed.json.message).toMatch(
      /^The session had no window, so it was opened again with one, at the same address\. What had been typed and not sent is lost\. The browser window is your user's now\./,
    );
    const looks = await person("look");
    expect(looks.askedForWindow).toBe(true);
    expect(looks.tabs[0]).toEqual({ url: `${origin}/account`, title: "Account" });
    await person("done");
    expect((await wait()).json).toMatchObject({ status: "done" });
    const seen = await call("see", { session: "shop", headless: true });
    expect(text(seen)).toContain("Signed in as ana, same visit");
  }, 120_000);

  it("a window they close ends the session, and the browser with it", async () => {
    const { call, records } = await start({ window: true });
    await call("see", { session: "shop", headless: false, url: `${origin}/account` });
    const { pid } = records()[0]!.browser!;
    await call("handoff", { session: "shop" });
    const waiting = wait();
    await person("closeWindow");
    const gone = await waiting;
    expect(gone.isError).toBe(true);
    expect(gone.texts[0]).toBe(
      "wait_for_human failed: session_lost: The browser of session shop was gone: it crashed or was closed. Its tabs and its sign-ins are gone. Pass url to see or act to open one again.",
    );
    await waitUntil(10_000, () => records().length === 0 && running([pid]).length === 0, "the browser's end");
  }, 120_000);

  it("a CAPTCHA page ends it by itself once they are past it, and is told how to hand it over", async () => {
    const { call } = await start({ window: false });
    const blocked = await call("see", { session: "shop", headless: false, url: `${origin}/captcha` });
    expect(blocked.json.page_problem).toMatchObject({ kind: "captcha" });
    expect(blocked.texts.join("\n")).toContain("in the window of a session that you give them with handoff");
    const handed = await call("handoff", { session: "shop" });
    expect(handed.json.message).toContain("It also ends when the page that stands in the way is gone.");
    const waiting = wait();
    await person("click", { on: "#solve" });
    expect((await waiting).json).toMatchObject({ status: "block_page_gone" });
    const seen = await call("see", { session: "shop" });
    expect(seen.json).toMatchObject({ url_final: `${origin}/captcha`, title: expect.stringContaining("Account") });
    expect(seen.json.page_problem).toBeUndefined();
  }, 120_000);

  it("a dialog waits for their answer, and where they went meanwhile neither fails the next call nor is told", async () => {
    const { call, log } = await start({ window: false });
    await call("see", { session: "shop", headless: false, sites: [new URL(origin).host, "10.255.255.1"], url: `${origin}/account`, mocks: [{ url: "**/stats", status: 204 }] });
    await call("handoff", { session: "shop" });
    await person("startDialog", { on: "#ask" });
    await new Promise((r) => setTimeout(r, 500));
    await person("answer");
    // To an address the network guard refuses, to a site that is not on the list, and back.
    await person("goto", { url: "http://10.255.255.1/their-router" });
    await person("goto", { url: "https://bank.example/ana" });
    await person("goto", { url: `${origin}/account?back` });
    await person("startDialog", { on: "#ask" });
    await person("done");
    const over = await wait();
    expect(over.json).toMatchObject({ status: "done", message: expect.stringContaining("Meanwhile the window was kept from a site that is not one of this session's") });
    const seen = await call("see", { session: "shop", diagnostics: "full" });
    expect(seen.json).toMatchObject({ status: "ok", url_final: `${origin}/account?back` });
    // Nor what a simulated answer was used for.
    expect(seen.json.mocks).toMatchObject({ active: [expect.stringContaining("**/stats")], used: [] });
    // The dialog nobody answered was dismissed.
    expect(seen.texts.join("\n")).toContain("Not confirmed");
    const said = [over, seen].flatMap((r) => r.texts).join("\n") + log();
    for (const place of ["their-router", "bank.example"]) expect(said).not.toContain(place);
  }, 120_000);

  it("the tabs they opened are listed as theirs, and wait for a tab step", async () => {
    const { call } = await start({ window: false });
    await call("see", { session: "shop", headless: false, url: `${origin}/account` });
    await call("handoff", { session: "shop" });
    const open = async (url: string): Promise<void> => {
      const has = async (): Promise<boolean> => (await person("look")).tabs.some((t: { url: string; title: string }) => t.url === url && t.title === "Account");
      for (const end = Date.now() + 10_000; !(await has()); await new Promise((r) => setTimeout(r, 100))) {
        if (Date.now() > end) throw new Error(`${url} did not open`);
      }
    };
    await person("click", { on: "#tab" });
    await open(`${origin}/account?tab`);
    await person("openTab", { url: `${origin}/account?typed` });
    await open(`${origin}/account?typed`);
    await person("done");
    expect((await wait()).json.message).toContain("2 tabs were opened meanwhile. They count as the person's");
    const { json: list } = await call("act", { session: "shop", steps: [{ type: "tab", do: "list" }, { type: "tab", do: "close", index: 1 }] });
    expect(list.url_final).toBe(`${origin}/account`);
    expect(list.steps[0].output.tabs.map((t: { opened_by?: string; current?: boolean }) => [t.opened_by, t.current])).toEqual([
      [undefined, true],
      ["person", undefined],
      ["person", undefined],
    ]);
    expect(list.steps[1]).toMatchObject({ status: "error", error: expect.stringContaining("Tab 1 was opened by the person who had the browser, so it was not closed.") });
    const { json: used } = await call("act", { session: "shop", steps: [{ type: "tab", do: "switch", index: 2 }] });
    expect(used.url_final).toBe(`${origin}/account?typed`);
  }, 120_000);
});
