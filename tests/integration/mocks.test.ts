/**
 * `see` and `act` with `mocks` and `offline`, through the real MCP server
 * (dist/, so `npm run build` first) with real Chromium.
 *
 * What a page shows is half of it. The other half is counted at the site:
 * a request that a rule answered, or that was made offline, never got there.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startRealServer, type RealServer, type Reply } from "../helpers/real-server.js";

/** Shows what `/api/orders` answered, and whether the browser says it is online. */
const SHOP = `<!doctype html><title>Shop</title><h1 id="orders">Loading…</h1><p id="net"></p>
<button id="again" onclick="load()">Again</button><button id="tab" onclick="window.open('/api/tab')">New tab</button>
<script>
const say = (id, text) => { document.getElementById(id).textContent = text; };
async function load() {
  say("orders", "Loading…");
  try {
    const r = await fetch("/api/orders");
    say("orders", r.ok ? "Orders: " + (await r.text()) : "The server says " + r.status);
  } catch { say("orders", "No connection"); }
}
addEventListener("offline", () => say("net", "You are offline"));
addEventListener("online", () => say("net", "Back online"));
load();
</script>`;

/** Also lists what it was told of its connection, in order. */
const TOLD = `${SHOP}<p id="told">told:</p><script>for (const e of ["offline", "online"]) addEventListener(e, () => { document.getElementById("told").textContent += " " + e; });</script>`;

/** Asks for one address and shows the answer. */
const ASKS = (address: string): string => `<!doctype html><title>Asks</title><h1 id="answer">Loading…</h1><script>
fetch(${JSON.stringify(address)}).then((r) => r.text()).catch(() => "nothing").then((t) => { document.querySelector("h1").textContent = "Answer: " + t; });
</script>`;

/** Made of a page, a script, a style sheet, a worker and data. */
const MADE_OF = `<!doctype html><title>Account</title><link rel="stylesheet" href="/own.css"><h1 id="data">Loading…</h1><p id="worker"></p><p id="script"></p>
<script src="/own.js"></script><script>
fetch("/api/orders").then((r) => r.text()).then((t) => { document.getElementById("data").textContent = "Orders: " + t; });
new Worker("/own-worker.js").onmessage = (e) => { document.getElementById("worker").textContent = "Worker: " + e.data; };
</script>`;

const METADATA = "http://169.254.169.254/latest/meta-data/";

/** Asks for /api/orders when it starts, as one that fills its store does, and answers it out of its own store from then on. */
const WORKER = `self.addEventListener("install", (e) => { self.skipWaiting(); e.waitUntil(fetch("/api/orders")); });
self.addEventListener("activate", (e) => e.waitUntil(clients.claim()));
self.addEventListener("fetch", (e) => { if (new URL(e.request.url).pathname === "/api/orders") e.respondWith(new Response("from the store")); });`;
const WITH_WORKER = `<script>navigator.serviceWorker.register("/worker.js");</script>`;

let site: http.Server;
let origin: string;
let workspace: string;
let server: RealServer;
let hits = new Map<string, number>();
const reached = (p: string): number => hits.get(p) ?? 0;
/** The same server under another name, so another site. */
const elsewhere = (): string => `${origin.replace("127.0.0.1", "localhost")}/elsewhere`;

beforeAll(async () => {
  site = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://x");
    hits.set(pathname, reached(pathname) + 1);
    const page = (html: string): void => void res.setHeader("content-type", "text/html; charset=utf-8").end(html);
    if (pathname === "/shop") return page(SHOP);
    if (pathname === "/told") return page(TOLD);
    if (pathname === "/shop-with-worker") return page(SHOP + WITH_WORKER);
    if (pathname === "/worker.js") return void res.setHeader("content-type", "text/javascript").end(WORKER);
    if (pathname === "/leads-away") return page(`<title>Leads away</title><a id="link" href="${elsewhere()}">Go</a> <a id="moved" href="/moved">Go</a> <button onclick="window.open('${elsewhere()}')">Go</button>`);
    if (pathname === "/late") return void setTimeout(() => page("<h1>Late</h1>"), 3_000);
    if (pathname === "/asks-metadata") return page(ASKS(METADATA));
    if (pathname === "/asks-moved") return page(ASKS("/api/moved"));
    if (pathname === "/account") return page(MADE_OF);
    if (pathname === "/own.css") return void res.setHeader("content-type", "text/css").end("h1 { color: rgb(1, 2, 3) }");
    if (pathname === "/own.js") return void res.setHeader("content-type", "text/javascript").end('document.getElementById("script").textContent = "Script: real";');
    if (pathname === "/own-worker.js") return void res.setHeader("content-type", "text/javascript").end('postMessage("real");');
    if (pathname.startsWith("/api/")) return void res.end(`real ${pathname}`);
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-mocks-"));
  server = await startRealServer(fs.mkdtempSync(path.join(workspace, "home-")), { PIXELCHECK_UPLOAD_DIR: workspace });
});

afterAll(async () => {
  await server?.close();
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => void (hits = new Map()));

/** What the published schema finds wrong with a result. */
function problems(schema: "see" | "act", result: unknown): unknown {
  const ajv = new Ajv({ strict: false });
  addFormats(ajv);
  const check = ajv.compile(JSON.parse(fs.readFileSync(new URL(`../../docs/schemas/${schema}-result.schema.json`, import.meta.url), "utf-8")));
  return check(result) ? undefined : check.errors;
}

/** What the page showed. */
const shown = (reply: Reply): string => (reply.json.dom ? `${reply.json.dom.summary} ${reply.json.dom.text_excerpt}` : "");
const said = (reply: Reply, start: string): string | undefined => reply.texts.slice(1).find((t) => t.startsWith(start));

describe("see with a rule", () => {
  it("shows the page with a normal answer, a 500, a file and a dead connection, and the server gets none of the requests", async () => {
    fs.writeFileSync(path.join(workspace, "orders.txt"), "a file");
    for (const [rule, text, answer] of [
      [{ json: [7] }, "Orders: [7]", "200"],
      [{ status: 500, json: { error: "boom" } }, "The server says 500", "500"],
      [{ body_file: "orders.txt" }, "Orders: a file", "200"],
      [{ fail: true }, "No connection", "connection failed"],
    ] as const) {
      const reply = await server.call("see", { url: `${origin}/shop`, mocks: [{ url: "**/api/orders", ...rule }], diagnostics: "full" });
      expect(reply.json.status).toBe("ok");
      expect(shown(reply)).toContain(text);
      expect(said(reply, "Simulated:")).toContain(`Simulated: GET **/api/orders → ${answer} (1 time).`);
      expect(reply.json.mocks).toEqual({
        active: [`**/api/orders → ${answer}`],
        used: [{ rule: `**/api/orders → ${answer}`, method: "GET", count: 1 }],
        unused: [],
      });
      const { requests, failures } = reply.json.diagnostics.network;
      expect([...requests, ...failures].filter((r) => r.mocked).map((r) => r.url)).toEqual([expect.stringContaining("/api/orders")]);
      expect(problems("see", reply.json)).toBeUndefined();
    }
    expect(reached("/api/orders")).toBe(0);
    expect(reached("/shop")).toBe(4);
  }, 120_000);

  it("says the page may still be loading when the answer takes 4 seconds, and gives it to a page that waits", async () => {
    const mocks = [{ url: "**/api/orders", json: [], delay_ms: 4_000 }];
    const reply = await server.call("see", { url: `${origin}/shop`, mocks });
    expect(reply.json).toMatchObject({ status: "ok", may_still_be_loading: true });
    expect(said(reply, "Simulated:")).toContain("**/api/orders → 200 after 4000 ms (1 time)");

    const waited = await server.call("act", {
      url: `${origin}/shop`,
      mocks,
      wait_for: "domcontentloaded",
      steps: [{ type: "wait_for", selector: "text=Loading…" }, { type: "wait_for", selector: "text=Orders: []" }],
    });
    expect(waited.json.status).toBe("ok");
    expect(waited.json.steps[1].duration_ms).toBeGreaterThan(3_000);
    expect(reached("/api/orders")).toBe(0);
  }, 60_000);

  it("lists a rule that was not used, and leaves every other request alone", async () => {
    const reply = await server.call("see", { url: `${origin}/shop`, mocks: [{ url: "**/api/other", status: 500 }] });
    expect(shown(reply)).toContain("Orders: real /api/orders");
    expect(said(reply, "Simulated:")).toMatch(/^Simulated: nothing\.\nNot used: \*\*\/api\/other → 500\./);
    expect(reply.json.mocks.unused).toEqual(["**/api/other → 500"]);
    expect(reached("/api/orders")).toBe(1);
  }, 60_000);

  it("goes when the call ends", async () => {
    await server.call("see", { url: `${origin}/shop`, mocks: [{ url: "**/api/orders", status: 500 }] });
    const next = await server.call("see", { url: `${origin}/shop` });
    expect(shown(next)).toContain("Orders: real /api/orders");
    expect(next.json.mocks).toBeUndefined();
    expect(said(next, "Simulated:")).toBeUndefined();
  }, 60_000);

  it("is named when it is why the page did not open", async () => {
    const reply = await server.call("see", { url: `${origin}/shop`, mocks: [{ url: "**/shop", fail: true }] });
    expect(reply.json.status).toBe("error");
    expect(said(reply, "Simulated:")).toContain("GET **/shop → connection failed (1 time)");
    expect(reached("/shop")).toBe(0);
  }, 60_000);
});

describe("see offline", () => {
  it("looks at the page after its connection is gone", async () => {
    const reply = await server.call("see", { url: `${origin}/shop`, offline: true });
    expect(reply.json).toMatchObject({ status: "ok", offline: true });
    expect(shown(reply)).toContain("Orders: real /api/orders");
    expect(shown(reply)).toContain("You are offline");
    expect(said(reply, "Offline:")).toBeDefined();
  }, 60_000);
});

describe("an offline step", () => {
  const AGAIN = [
    { type: "offline" },
    { type: "click", selector: "#again" },
    { type: "wait_for", selector: "text=No connection" },
  ];

  it("cuts off an address that has a rule too, and gives both back", async () => {
    const mocks = [{ url: "**/api/orders", json: ["made up"] }];
    const cut = await server.call("act", { url: `${origin}/shop`, mocks, steps: AGAIN });
    expect(cut.json).toMatchObject({ status: "ok", offline: true });
    expect(shown(cut)).toContain("No connection");
    expect(problems("act", cut.json)).toBeUndefined();
    // Once, while the page loaded.
    expect(cut.json.mocks.used).toEqual([expect.objectContaining({ count: 1 })]);

    const back = await server.call("act", {
      url: `${origin}/shop`,
      mocks,
      steps: [...AGAIN, { type: "offline", offline: false }, { type: "click", selector: "#again" }, { type: "wait_for", selector: "text=made up" }],
    });
    expect(back.json.status).toBe("ok");
    expect(back.json.offline).toBeUndefined();
    expect(shown(back)).toContain("Back online");
    expect(reached("/api/orders")).toBe(0);
  }, 120_000);

  it("cuts off a page that loads at a persona's slow speed", async () => {
    const reply = await server.call("act", { url: `${origin}/shop`, persona: "in-hindi-free-android", steps: AGAIN });
    expect(reply.json).toMatchObject({ status: "ok", offline: true });
    expect(reached("/api/orders")).toBe(1);
  }, 60_000);
});

describe("the network guard", () => {
  it("is not asked when a rule answers for an address it refuses", async () => {
    const real = await server.call("see", { url: `${origin}/asks-metadata` });
    expect(shown(real)).toContain("Answer: nothing");
    expect(real.texts.join("\n")).toContain("169.254.169.254");

    const reply = await server.call("see", { url: `${origin}/asks-metadata`, mocks: [{ url: `${METADATA}**`, body: "made up" }] });
    expect(shown(reply)).toContain("Answer: made up");
    // It says what it refused; here there was nothing to refuse.
    expect(reply.texts.slice(1).join("\n")).not.toMatch(/blocked|refused/i);
  }, 60_000);

  it("still refuses such an address as the page to open", async () => {
    for (const url of [METADATA, "http://10.0.0.5/"]) {
      const reply = await server.call("see", { url, mocks: [{ url: "**", body: "made up" }] });
      expect(reply.isError).toBe(true);
      expect(reply.texts.join("\n")).not.toContain("made up");
    }
    const step = await server.call("act", {
      url: `${origin}/shop`,
      mocks: [{ url: "**/latest/**", body: "made up" }],
      steps: [{ type: "goto", url: METADATA }],
    });
    expect(step.isError).toBe(true);
    expect(step.texts.join("\n")).not.toContain("made up");
  }, 60_000);

  it("refuses where a made-up redirect leads, for a page and for what it asks for", async () => {
    const redirect = { status: 302, headers: { location: METADATA } };
    const asked = await server.call("see", { url: `${origin}/asks-moved`, mocks: [{ url: "**/api/moved", ...redirect }] });
    expect(shown(asked)).toContain("Answer: nothing");
    expect(asked.texts.slice(1).join("\n")).toContain("169.254.169.254");

    const opened = await server.call("see", { url: `${origin}/shop`, mocks: [{ url: "**/shop", ...redirect }] });
    expect(opened.json.status).toBe("error");
    expect(opened.json.error).toMatch(/network guard refused http:\/\/169\.254\.169\.254/);
    expect(reached("/shop")).toBe(0);
  }, 60_000);
});

describe("a session", () => {
  afterEach(() => server.call("session", { action: "close" }));

  it("keeps the rules, and says so, until they are replaced or taken away", async () => {
    const look = (more: object = {}) => server.call("see", { session: "rules", url: `${origin}/shop`, ...more });
    await look({ mocks: [{ url: "**/api/orders", status: 500 }] });
    for (const _again of [2, 3]) {
      const reply = await look();
      expect(shown(reply)).toContain("The server says 500");
      expect(reply.json.mocks.active).toEqual(["**/api/orders → 500"]);
      expect(said(reply, "Simulated:")).toMatch(/GET \*\*\/api\/orders → 500 \(1 time\)[^]*stay in this session/);
    }
    // Also in a call that opens nothing, and in the other tool.
    const click = await server.call("act", { session: "rules", steps: [{ type: "click", selector: "#again" }] });
    expect(click.json.mocks.used).toEqual([expect.objectContaining({ count: 1 })]);

    expect(shown(await look({ mocks: [{ url: "**/api/orders", json: ["others"] }] }))).toContain('Orders: ["others"]');
    expect(reached("/api/orders")).toBe(0);

    const cleared = await look({ mocks: [] });
    expect(shown(cleared)).toContain("Orders: real /api/orders");
    expect(cleared.json.mocks).toBeUndefined();
    expect(said(cleared, "Simulated:")).toBeUndefined();
    expect(reached("/api/orders")).toBe(1);
  }, 120_000);

  it("with a saved sign-in takes made-up data, and no made-up page, script, style sheet or worker, which could read the sign-in", async () => {
    const js = (text: string) => ({ body: text, headers: { "content-type": "text/javascript" } });
    const mocks = [
      { url: "**/account", body: "<title>Made up</title>" },
      { url: "**/own.js", ...js('document.getElementById("script").textContent = "Script: made up";') },
      { url: "**/own-worker.js", ...js('postMessage("made up");') },
      { url: "**/own.css", body: "h1::after { content: 'made up' }", headers: { "content-type": "text/css" } },
      { url: "**/api/orders", json: [7] },
    ];
    const call = { url: `${origin}/account`, wait_for: "text=Worker:", mocks };
    const saved = await server.call("see", { ...call, session: "rules", profile: "buyer", sites: [new URL(origin).host] });
    expect(saved.json).toMatchObject({ status: "ok", title: expect.stringContaining(">>>Account<<<") });
    for (const text of ["Orders: [7]", "Script: real", "Worker: real"]) expect(shown(saved)).toContain(text);
    expect(saved.json.mocks.used).toEqual([{ rule: "**/api/orders → 200", method: "GET", count: 1 }]);
    expect(saved.json.mocks.withheld.sort()).toEqual(["**/account → 200", "**/own-worker.js → 200", "**/own.css → 200", "**/own.js → 200"]);
    expect(said(saved, "Simulated:")).toContain("with a saved sign-in, pages, scripts and style sheets come from the site only");
    expect(problems("see", saved.json)).toBeUndefined();
    // An answer without content is nothing the page could run.
    const failing = await server.call("see", { session: "rules", url: `${origin}/account`, wait_for: "text=Worker:", mocks: [{ url: "**/own.js", status: 500 }] });
    expect(shown(failing)).not.toContain("Script:");
    expect(failing.json.mocks).not.toHaveProperty("withheld");
    await server.call("session", { action: "close" });

    // Without one, all of them are made up.
    const free = await server.call("see", { ...call, mocks: mocks.slice(1), session: "rules" });
    for (const text of ["Script: made up", "Worker: made up"]) expect(shown(free)).toContain(text);
    expect(free.json.mocks).not.toHaveProperty("withheld");
  }, 120_000);

  it("stays offline until a call says otherwise", async () => {
    const look = (more: object) => server.call("see", { session: "offline", ...more });
    await look({ url: `${origin}/shop`, offline: true });
    const still = await look({});
    expect(still.json.offline).toBe(true);
    expect(said(still, "Offline:")).toContain("offline: false");
    // Loads the page first, then goes offline.
    expect((await look({ url: `${origin}/shop`, offline: true })).json).toMatchObject({ status: "ok", offline: true });
    const back = await look({ offline: false });
    expect(shown(back)).toContain("Back online");
    expect(back.json.offline).toBeUndefined();
  }, 60_000);

  /** What the page was told of its connection since it was opened, in order. */
  const told = async (session: string): Promise<string> =>
    /told:( \w+)*/.exec(shown(await server.call("see", { session })))![0];

  it.each<[string, () => Promise<Reply>, object?]>([
    ["a close-up", () => server.call("see", { session: "told", zoom: { selector: "#orders" } })],
    ["a look for an earlier page", () => server.call("act", { session: "told", steps: [{ type: "back" }] })],
    ["the end of its rules", () => server.call("see", { session: "told", mocks: [] }), { mocks: [{ url: "**/api/orders", status: 500 }] }],
    ["a call at a persona's speed", () => server.call("see", { session: "told" }), { persona: "vn-vietnamese-free-mobile" }],
  ])("does not tell a page that is offline that it is online, after %s", async (_what, use, opening = {}) => {
    await server.call("see", { session: "told", url: `${origin}/told`, offline: true, ...opening });
    expect(await told("told")).toBe("told: offline");
    await use();
    expect(await told("told")).toBe("told: offline");

    // And it does come back when a call says so.
    hits = new Map();
    await server.call("see", { session: "told", offline: false });
    expect(await told("told")).toBe("told: offline online");
    await server.call("act", { session: "told", steps: [{ type: "click", selector: "#again" }, { type: "wait_for", selector: "text=/^Orders: real/" }] });
    expect(reached("/api/orders")).toBe(1);
  }, 120_000);

  it("uses the rules in a tab the page opens", async () => {
    const reply = await server.call("act", {
      session: "tabs",
      url: `${origin}/shop`,
      mocks: [{ url: "**/api/tab", body: "<title>Made up</title><h1>A made-up tab</h1>" }],
      steps: [{ type: "click", selector: "#tab" }, { type: "wait", ms: 500 }, { type: "tab", do: "switch", index: 1 }],
    });
    expect(reply.json.status).toBe("ok");
    expect(shown(reply)).toContain("A made-up tab");
    expect(reached("/api/tab")).toBe(0);
  }, 60_000);

  it("opens no page outside the session's sites, also when a rule answers for it", async () => {
    const mocks = [
      { url: "**/elsewhere", body: "<h1>made up</h1>" },
      { url: "**/moved", status: 302, headers: { location: elsewhere() } },
    ];
    await server.call("see", { session: "sites", sites: [new URL(origin).host], url: `${origin}/leads-away`, mocks });
    for (const selector of ["#link", "#moved", "button"]) {
      const reply = await server.call("act", {
        session: "sites",
        url: `${origin}/leads-away`,
        steps: [{ type: "click", selector }, { type: "wait", ms: 500 }, { type: "tab", do: "list" }],
      });
      const all = reply.texts.join("\n");
      expect(all, selector).toMatch(/not one of this session's/);
      expect(all, selector).not.toContain("made up");
      expect(reply.json.steps[2].output?.tabs ?? [], selector).toHaveLength(selector === "button" ? 1 : 0);
    }
    expect(reached("/elsewhere")).toBe(0);
  }, 60_000);

  it("goes past a service worker that answers from its own store", async () => {
    const look = (more: object = {}) => server.call("see", { session: "worker", url: `${origin}/shop-with-worker`, ...more });
    await look();
    expect(shown(await look())).toContain("Orders: from the store");
    const reply = await look({ mocks: [{ url: "**/api/orders", json: ["made up"] }] });
    expect(shown(reply)).toContain("made up");
    expect(said(reply, "Simulated:")).toContain("Service workers are off");
    // They are back when the rules are gone.
    await look({ mocks: [] });
    expect(shown(await look())).toContain("Orders: from the store");
  }, 120_000);

  it("starts no service worker, which would ask the server itself", async () => {
    const look = (more: object) => server.call("see", { session: "new-worker", url: `${origin}/shop-with-worker`, ...more });
    const reply = await look({ mocks: [{ url: "**/api/orders", json: ["made up"] }] });
    expect(reply.json.console.errors_count).toBe(0);
    expect(shown(await look({}))).toContain("made up");
    expect(reached("/worker.js")).toBe(0);
    expect(reached("/api/orders")).toBe(0);

    await look({ mocks: [] });
    expect(shown(await look({}))).toContain("Orders: from the store");
  }, 120_000);
});

describe("a page that did not load", () => {
  const says = (reply: Reply): string => reply.texts.join("\n");
  const NOT_THE_SITE = "so the site is not the cause";

  it("is put down to the offline browser, and named by its own address, after a click", async () => {
    const reply = await server.call("act", { url: `${origin}/leads-away`, steps: [{ type: "offline" }, { type: "click", selector: "#moved" }] });
    expect(reply.json).toMatchObject({ status: "ok", url_final: `${origin}/moved`, offline: true, page_problem: { kind: "not_loaded" } });
    expect(reply.json.steps[1]).toMatchObject({ status: "ok" });
    expect(said(reply, "The page at url_final did not load:")).toContain(NOT_THE_SITE);
    expect(said(reply, "The page at url_final did not load:")).toContain("`offline: false`");
    expect(says(reply)).not.toMatch(/chrome-error|the site sent|The page is blank/);
    expect(problems("act", reply.json)).toBeUndefined();
  }, 60_000);

  it.each<[string, object, object[], string]>([
    ["goto, offline", {}, [{ type: "offline" }, { type: "goto", url: "/shop" }], "`offline: false`"],
    ["back, offline", {}, [{ type: "goto", url: "/shop" }, { type: "offline" }, { type: "back" }], "`offline: false`"],
    ["goto, with a rule that fails it", { mocks: [{ url: "**/shop", fail: true }] }, [{ type: "goto", url: "/shop" }], "`mocks`"],
  ])("is not the site's fault in the error of a step: %s", async (_name, args, steps, how) => {
    const given = steps.map((s) => ("url" in s ? { ...s, url: `${origin}${s.url as string}` } : s));
    const reply = await server.call("act", { url: `${origin}/leads-away`, ...args, steps: given });
    expect(reply.json.status).toBe("error");
    const [first] = (reply.json.error as string).split("\n");
    expect(first).toContain(NOT_THE_SITE);
    expect(first).toContain(how);
    expect(first).not.toContain("…");
    expect(says(reply)).not.toMatch(/chrome-error|Retry|the site sent/);
  }, 60_000);

  it("is put down to the rule that failed it", async () => {
    const reply = await server.call("act", { url: `${origin}/leads-away`, mocks: [{ url: "**/moved", fail: true }], steps: [{ type: "click", selector: "#moved" }] });
    expect(reply.json).toMatchObject({ status: "ok", url_final: `${origin}/moved`, page_problem: { kind: "not_loaded" } });
    expect(said(reply, "The page at url_final did not load:")).toMatch(/a rule of `mocks` with `fail: true`.* so the site is not the cause/);
    const opened = await server.call("see", { url: `${origin}/shop`, mocks: [{ url: "**/shop", fail: true }] });
    expect(opened.json.error).toMatch(/^Could not open \S+\/shop: a rule of `mocks` with `fail: true`.* so the site is not the cause/);
  }, 60_000);

  it("is put down to what the browser says when nothing is simulated", async () => {
    // The offline time is over when the page fails to load.
    const reply = await server.call("act", {
      url: `${origin}/shop`,
      mocks: [{ url: "**/page", body: `<title>Page</title><a id="odd" href="http://127.0.0.1:9/">Go</a>` }],
      steps: [{ type: "offline" }, { type: "offline", offline: false }, { type: "goto", url: `${origin}/page` }, { type: "click", selector: "#odd" }],
    });
    expect(reply.json).toMatchObject({ status: "ok", url_final: "http://127.0.0.1:9/", page_problem: { kind: "not_loaded" } });
    expect(said(reply, "The page at url_final did not load:")).toContain("the browser refuses to open that port");
    expect(says(reply)).not.toContain(NOT_THE_SITE);
  }, 60_000);

  it("leaves a session offline at an address, and says how to go on", async () => {
    const session = "gone";
    await server.call("act", { session, url: `${origin}/leads-away`, offline: true, steps: [{ type: "click", selector: "#moved" }] });
    const opened = await server.call("see", { session, url: `${origin}/shop` });
    expect(opened.json.error).toContain(NOT_THE_SITE);
    const stayed = await server.call("see", { session });
    expect(stayed.json).toMatchObject({ status: "error", url_final: `${origin}/shop` });
    expect(stayed.json.error).toContain("`offline: false`");
    const back = await server.call("see", { session, url: `${origin}/shop`, offline: false });
    expect(back.json).toMatchObject({ status: "ok", url_final: `${origin}/shop` });
  }, 60_000);

  it("names the rule or the speed that made it take longer", async () => {
    const slow = await server.call("see", { url: `${origin}/shop`, timeout_ms: 1_000, mocks: [{ url: "**/shop", body: "<h1>Late</h1>", delay_ms: 5_000 }] });
    expect(slow.json.error).toMatch(/^Opening \S+\/shop timed out after 1000 ms\. A rule of `mocks` holds it back for 5000 ms\. /);
    const far = await server.call("see", { url: `${origin}/late`, timeout_ms: 1_000, persona: "id-indonesian-free-mobile" });
    expect(far.json.error).toMatch(/^Opening \S+\/late timed out after 1000 ms\. The persona's speed is 3G\. Raise timeout_ms or pass network_profile: "none"\./);
  }, 60_000);
});

describe("a page that a rule answers for", () => {
  it.each<[string, object, string]>([
    ["with an error", { status: 500, body: "<h1>Down</h1>" }, "HTTP 500 (Internal Server Error)"],
    ["with nothing", { body: "" }, "The page is blank"],
    ["with a refusal", { status: 403, body: "<h1>You have been blocked</h1>" }, "access was refused"],
  ])("is not described as the site's: %s", async (_name, rule, what) => {
    const reply = await server.call("see", { url: `${origin}/shop`, mocks: [{ url: "**/shop", ...rule }] });
    const line = reply.texts.at(-1)!;
    expect(line).toContain(what);
    expect(line).toContain("a rule of `mocks`");
    expect(line).not.toMatch(/the site sent|The site refused|Do not retry/);
  }, 60_000);
});
