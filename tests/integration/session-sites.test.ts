/**
 * The `sites` of a session: its tabs open no other site, whichever way a page
 * tries, and the reply says so. Real MCP server (dist/, so `npm run build`
 * first) with real Chromium, and two web servers: a site on the list, and
 * another one that counts what reaches it.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startRealServer, type RealServer, type Reply } from "../helpers/real-server.js";

let workspace: string;
let server: RealServer;
let shop: string;
let other: string;
/** What reached the other site: method and path. */
let reached: string[] = [];
const sites: http.Server[] = [];

async function site(answer: (req: http.IncomingMessage, res: http.ServerResponse) => void): Promise<string> {
  const s = http.createServer((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    answer(req, res);
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  sites.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const page = (body: string): string => `<!doctype html><title>Shop</title><h1>Shop</h1>${body}`;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "session-sites-"));
  other = await site((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    res.end("<!doctype html><title>Other</title><p>Text of the other site</p>");
  });
  shop = await site((req, res) => {
    const pages: Record<string, string> = {
      "/": `<a id="link" href="${other}/link">link</a>
        <a id="tab" href="${other}/tab" target="_blank">tab</a>
        <a id="moved" href="/moved">moved</a>
        <button id="popup" onclick="window.open('${other}/popup')">popup</button>
        <button id="script" onclick="setTimeout(() => { location.href = '${other}/script'; }, 50)">script</button>
        <button id="later" onclick="setTimeout(() => { location.href = '${other}/later'; }, 4000)">later</button>
        <button id="own" onclick="window.open('/own')">own</button>
        <form method="post" action="${other}/form"><input name="note" value="x"><button id="send">send</button></form>`,
      // The browser fetches the other page now, and shows it later without asking for it again.
      "/ahead": `<script type="speculationrules">{"prefetch":[{"source":"list","urls":["${other}/ahead"],"eagerness":"immediate"}]}</script>
        <a id="ahead" href="${other}/ahead">link</a>
        <a id="ahead-tab" href="${other}/ahead" target="_blank">tab</a>
        <button id="ahead-later" onclick="setTimeout(() => { location.href = '${other}/ahead'; }, 4000)">later</button>`,
      "/own": `<a id="out" href="${other}/from-tab">out</a><a id="out-tab" href="${other}/tab-of-tab" target="_blank">out</a>`,
      "/sends-on": `<script>location.replace("${other}/sends-on")</script>`,
      // Before it has loaded, which it then never does.
      "/sends-on-loading": `<img src="/slow"><script>setTimeout(() => { location.href = "${other}/loading"; }, 200)</script>`,
      // Stopped there, it goes to a page on the list, which takes its time.
      "/sends-on-twice": `<script>location.href = "${other}/first"; setTimeout(() => { location.href = "/slow"; }, 200)</script>`,
      "/embeds": `<iframe src="${other}/frame"></iframe><img src="${other}/image.png">`,
    };
    if (req.url === "/moved") {
      res.writeHead(302, { location: `${other}/moved` }).end();
      return;
    }
    if (req.url === "/slow") return void setTimeout(() => res.end(page("Slow page")), 2_000);
    res.end(page(pages[req.url ?? "/"] ?? ""));
  });
  // The network guard lets the page reach the other server, so that only the list is in its way.
  server = await startRealServer(path.join(workspace, "home"), { PIXELCHECK_ALLOW_HOSTS: new URL(other).host });
  const opened = await server.call("see", { session: "shop", sites: [new URL(shop).host], url: `${shop}/` });
  expect(opened.json).toMatchObject({ status: "ok" });
}, 60_000);

afterAll(async () => {
  await server?.close();
  for (const s of sites) {
    s.closeAllConnections();
    s.close();
  }
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => void (reached = []));

const click = (id: string): Promise<Reply> =>
  server.call("act", { session: "shop", url: `${shop}/`, steps: [{ type: "click", selector: `#${id}` }] });

const tabs = async (): Promise<number> => (await server.call("session", { action: "list" })).json.sessions[0].tabs;

/** The page the session has now, which the call must have left alone. */
async function stillAtShop(): Promise<void> {
  const { json, texts } = await server.call("see", { session: "shop" });
  expect(json).toMatchObject({ status: "ok", url_final: `${shop}/` });
  expect(json.title).toContain("Shop");
  expect(texts.join("\n")).not.toContain("site_refused");
}

describe("a page that leads to a site not on the list", () => {
  it.each([
    ["a link", "link"],
    ["a script", "script"],
    ["a redirect of a page on the list", "moved"],
    ["a form", "send"],
  ])("is stopped, and the step fails, when it does so with %s", async (_, id) => {
    const reply = await click(id);
    expect(reply.isError).toBe(true);
    expect(reply.json.error).toContain(`The page tried to go to ${other}, which is not one of this session's sites, and was stopped.`);
    expect(reply.json).toMatchObject({ status: "error", title: "", dom: null, screenshot: null });
    expect(reply.texts.join("\n")).not.toContain("Text of the other site");
    expect(reached).toEqual([]);
    await stillAtShop();
  }, 60_000);

  it.each([
    ["a link", "tab"],
    ["a script", "popup"],
  ])("gets no new tab with %s, and the reply says so", async (_, id) => {
    const reply = await click(id);
    expect(reply.json).toMatchObject({ status: "ok", url_final: `${shop}/` });
    expect(reply.texts.at(-1)).toBe(
      `site_refused: A page tried to go to a site that is not one of this session's, and was stopped: ${other}, in a new tab. The sites are ${new URL(shop).host}.`,
    );
    expect(reached).toEqual([]);
    expect(await tabs()).toBe(1);
    await stillAtShop();
  }, 60_000);

  it("is not opened when the call asks for it, directly or through the site", async () => {
    const direct = await server.call("see", { session: "shop", url: `${other}/direct` });
    expect(direct.json.error).toContain(`Could not open ${other}/direct: ${other} is not one of this session's sites.`);
    const step = await server.call("act", { session: "shop", steps: [{ type: "goto", url: `${other}/step` }] });
    expect(step.json.error).toContain(`Could not open ${other}/step`);
    const moved = await server.call("see", { session: "shop", url: `${shop}/moved` });
    expect(moved.json.error).toContain(`Could not open ${shop}/moved: it led to ${other}, which is not one of this session's sites.`);
    const sendsOn = await server.call("see", { session: "shop", url: `${shop}/sends-on` });
    expect(sendsOn.isError).toBe(true);
    expect(sendsOn.json.error).toContain(`${other}, which is not one of this session's sites`);
    expect(reached).toEqual([]);
  }, 60_000);

  it("ends the call then, and not when its time is up, if the page had not loaded yet", async () => {
    for (const path of ["/sends-on", "/sends-on-loading"]) {
      const began = performance.now();
      const { json } = await server.call("see", { session: "shop", url: shop + path });
      expect(json.error).toContain(`Could not open ${shop}${path}: it led to ${other}, which is not one of this session's sites.`);
      // The time is up after 30 s.
      expect(performance.now() - began).toBeLessThan(15_000);
    }
    expect(reached).toEqual([]);
  }, 90_000);

  it("waits for the page that a stopped one goes to instead", async () => {
    const { json } = await server.call("see", { session: "shop", url: `${shop}/sends-on-twice` });
    expect(json.error).toContain(`The page tried to go to ${other}, which is not one of this session's sites, and was stopped.`);
    const next = await server.call("see", { session: "shop" });
    expect(next.json).toMatchObject({ status: "ok", url_final: `${shop}/slow` });
    expect(reached).toEqual([]);
  }, 90_000);

  it("does not fail the next call when it did so between two calls", async () => {
    await click("later");
    await new Promise((r) => setTimeout(r, 4_000));
    const next = await server.call("see", { session: "shop" });
    expect(next.json).toMatchObject({ status: "ok", url_final: `${shop}/` });
    expect(next.texts.at(-1)).toContain(`site_refused: A page tried to go to a site that is not one of this session's, and was stopped: ${other}.`);
    expect(reached).toEqual([]);
    await stillAtShop();
  }, 60_000);
});

describe("a page of another site that the browser had fetched ahead", () => {
  /** Click `id` once the other page has been fetched. */
  const clickAhead = (id: string): Promise<Reply> =>
    server.call("act", { session: "shop", url: `${shop}/ahead`, steps: [{ type: "wait", ms: 1_500 }, { type: "click", selector: `#${id}` }] });

  it("is left as soon as it opens, and the step fails", async () => {
    const reply = await clickAhead("ahead");
    // Fetched once, and not asked for again when it opened.
    expect(reached).toEqual(["GET /ahead"]);
    expect(reply.isError).toBe(true);
    expect(reply.json.error).toContain(`The page went to ${other}, which is not one of this session's sites, and was closed.`);
    expect(reply.json.error).toContain("The tab is empty now.");
    expect(reply.json).toMatchObject({ status: "error", title: "", dom: null, screenshot: null });
    expect(reply.texts.join("\n")).not.toContain("Text of the other site");
    const next = await server.call("see", { session: "shop" });
    expect(next.texts.join("\n")).toContain("Session shop has no page open now. Pass url to open one.");
  }, 60_000);

  it("is closed when it opened in a new tab, and the reply says so", async () => {
    const reply = await clickAhead("ahead-tab");
    expect(reached).toEqual(["GET /ahead"]);
    expect(reply.json).toMatchObject({ status: "ok", url_final: `${shop}/ahead` });
    expect(reply.texts.at(-1)).toBe(
      `site_refused: A page went to a site that is not one of this session's, and was closed again: ${other}, in a new tab. The sites are ${new URL(shop).host}.`,
    );
    expect(reply.texts.join("\n")).not.toContain("Text of the other site");
    expect(await tabs()).toBe(1);
  }, 60_000);

  it("is left between two calls too, and the next call says why there is no page", async () => {
    await clickAhead("ahead-later");
    await new Promise((r) => setTimeout(r, 4_000));
    expect((await server.call("session", { action: "list" })).json.sessions[0].url).toBeNull();
    const next = await server.call("see", { session: "shop" });
    expect(next.isError).toBe(true);
    expect(next.texts.join("\n")).toContain(`A page went to a site that is not one of this session's, and was closed again: ${other}.`);
    expect(next.texts.join("\n")).toContain("Session shop has no page open now. Pass url to open one.");
  }, 60_000);
});

describe("a page on the list", () => {
  it("loads its frames and images from other sites", async () => {
    const reply = await server.call("see", { session: "shop", url: `${shop}/embeds` });
    expect(reply.json).toMatchObject({ status: "ok" });
    expect(reply.texts.join("\n")).not.toContain("site_refused");
    expect(reached.sort()).toEqual(["GET /frame", "GET /image.png"]);
  }, 60_000);

  it("opens in a new tab", async () => {
    expect((await click("own")).json).toMatchObject({ status: "ok" });
    expect(await tabs()).toBe(2);
  }, 60_000);

  it("is held to the list in a tab the call has switched to as well", async () => {
    const steps = (id: string): object[] => [
      { type: "click", selector: "#own" },
      { type: "tab", do: "switch", index: 1 },
      { type: "click", selector: `#${id}` },
    ];
    const act = (id: string): Promise<Reply> => server.call("act", { session: "tabs", sites: [new URL(shop).host], url: `${shop}/`, steps: steps(id) });
    const tab = await act("out-tab");
    expect(tab.json).toMatchObject({ status: "ok", url_final: `${shop}/own` });
    expect(tab.texts.at(-1)).toContain(`was stopped: ${other}, in a new tab.`);
    expect((await server.call("act", { session: "tabs", steps: [{ type: "tab", do: "close" }] })).json).toMatchObject({ status: "ok", url_final: `${shop}/` });

    const link = await act("out");
    expect(link.isError).toBe(true);
    expect(link.json.error).toContain(`The page tried to go to ${other}, which is not one of this session's sites, and was stopped.`);
    expect(reached).toEqual([]);
    expect((await server.call("see", { session: "tabs" })).json).toMatchObject({ status: "ok", url_final: `${shop}/own` });
  }, 60_000);
});
