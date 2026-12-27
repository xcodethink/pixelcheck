/**
 * A run's requests to this machine that the proxy cannot place by their
 * headers: an image, a link, a redirect. The browser's own account of the
 * request decides, and only a request a page on this machine made, with
 * every redirect on its way on this machine too, gets through.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { _setLookupKeepForTests } from "../src/core/net-guard/lookups.js";
import { writtenRules } from "../src/core/net-guard/policy.js";
import { _setDialForTests, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { closeScope, runWithNetGuard, startScopedGuardProxy, type NetGuardScope } from "../src/core/net-guard/scope.js";
import { SeenRequests, type BrowserRequest } from "../src/core/net-guard/seen-requests.js";

const HERE = "http://localhost:3000/page";
const ELSEWHERE = "http://site.test/page";
const TARGET = "http://127.0.0.1:9000/x";

describe("whether a page on this machine makes a request", () => {
  let seen: SeenRequests;
  beforeEach(() => {
    vi.useFakeTimers();
    seen = new SeenRequests((host) => host === "localhost" || host === "127.0.0.1");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const note = (over: Partial<BrowserRequest> = {}): void => seen.note({ method: "GET", url: TARGET, earlier: [], ...over });
  const asks = (site = "cross-site", method = "GET", url = TARGET): Promise<boolean> => {
    const answer = seen.asksFor(method, new URL(url), site);
    void vi.advanceTimersByTimeAsync(5_000);
    return answer;
  };
  const openElsewhere = (): void => seen.note({ method: "GET", url: ELSEWHERE, earlier: [], page: "tab" });

  it.each<[string, Partial<BrowserRequest>, boolean]>([
    ["its Referer is here", { referer: HERE }, true],
    ["its Referer is elsewhere", { referer: ELSEWHERE }, false],
    ["its Referer is not an address", { referer: "here" }, false],
    ["a server here sent it on", { referer: HERE, earlier: ["http://localhost:3000/go"] }, true],
    ["a server elsewhere sent it on, though a page here asked", { referer: HERE, earlier: ["http://site.test/go"] }, false],
    ["one of several servers on its way was elsewhere", { referer: HERE, earlier: ["http://localhost:3000/a", "http://site.test/b", "http://localhost:3000/c"] }, false],
  ])("%s", async (_name, request, expected) => {
    openElsewhere();
    note(request);
    expect(await asks()).toBe(expected);
  });

  it("takes a request that names no page to be from here only while no page elsewhere was opened", async () => {
    note({ page: "tab", url: HERE });
    note();
    expect(await asks()).toBe(true);
    openElsewhere();
    note();
    expect(await asks()).toBe(false);
  });

  it("does not take an address the run opened itself for a link of a page", async () => {
    note({ page: "tab" });
    expect(await asks("none")).toBe(false);
    // No Fetch Metadata, as over plain http to a name: nothing tells the two apart.
    note({ page: "tab" });
    expect(await asks("")).toBe(false);
    note({ page: "tab" });
    expect(await asks("cross-site")).toBe(true);
    // A frame is always some page's doing.
    note({ page: "frame" });
    expect(await asks("")).toBe(true);
  });

  it("follows a server here that sends an opened address on, whatever was opened before", async () => {
    openElsewhere();
    note({ page: "tab", earlier: ["http://localhost:3000/login"] });
    expect(await asks("none")).toBe(true);
    note({ page: "tab", earlier: ["http://site.test/login"] });
    expect(await asks("none")).toBe(false);
  });

  it("answers for one request at a time, and for the same method and address", async () => {
    note({ referer: HERE });
    expect(await asks("cross-site", "GET", `${TARGET}?other`)).toBe(false);
    expect(await asks("cross-site", "POST")).toBe(false);
    expect(await asks("cross-site", "GET", `${TARGET}#fragment`)).toBe(true);
    expect(await asks()).toBe(false);
  });

  it("refuses first when a page elsewhere asks for the same address", async () => {
    note({ referer: HERE });
    note({ referer: ELSEWHERE });
    expect(await asks()).toBe(false);
    expect(await asks()).toBe(true);
  });

  it("waits a moment for the browser's account, and not for ever", async () => {
    const answer = seen.asksFor("GET", new URL(TARGET), "cross-site");
    await vi.advanceTimersByTimeAsync(500);
    note({ referer: HERE });
    expect(await answer).toBe(true);
    const late = seen.asksFor("GET", new URL(TARGET), "cross-site");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await late).toBe(false);
  });

  it("opens a tunnel to a host and port a page here called over https or wss, until the next visit", async () => {
    const opens = (host: string, port: number): Promise<boolean> => {
      const answer = seen.opensTunnel(host, port);
      void vi.advanceTimersByTimeAsync(5_000);
      return answer;
    };
    note({ url: "https://localhost:4000/a", referer: ELSEWHERE });
    expect(await opens("localhost", 4000)).toBe(false);
    note({ url: "https://localhost:4000/a", referer: "https://localhost:3000/" });
    expect(await opens("localhost", 4000)).toBe(true);
    expect(await opens("localhost", 4001)).toBe(false);
    note({ url: "wss://localhost:4002/socket" });
    expect(await opens("localhost", 4002)).toBe(true);
    seen.forgetTunnels();
    expect(await opens("localhost", 4000)).toBe(false);
    openElsewhere();
    note({ url: "wss://localhost:4002/socket" });
    expect(await opens("localhost", 4002)).toBe(false);
  });

  it("keeps a bounded number of requests nobody asked about", async () => {
    note({ referer: HERE });
    for (let i = 0; i < 1_000; i++) note({ url: `${TARGET}/${i}`, referer: HERE });
    expect(await asks()).toBe(false);
    expect(await asks("cross-site", "GET", `${TARGET}/999`)).toBe(true);
  });

  it("takes nothing on trust once pages of a hundred hosts were asked for", async () => {
    seen = new SeenRequests(() => true);
    for (let i = 0; i < 99; i++) seen.note({ method: "GET", url: `http://h${i}.localhost/`, earlier: [], page: "frame" });
    note();
    expect(await asks()).toBe(true);
    seen.note({ method: "GET", url: "http://last.localhost/", earlier: [], page: "frame" });
    note();
    expect(await asks()).toBe(false);
  });
});

describe("a run's guard, told of the browser's requests", () => {
  let servers: http.Server[] = [];
  let scope: NetGuardScope;
  let guard: GuardProxy;
  let app = 0;
  let api = 0;
  const received: string[] = [];

  function serve(name: string): Promise<number> {
    const server = http.createServer((req, res) => {
      received.push(`${name} ${req.url}`);
      res.end(name);
    });
    servers.push(server);
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
  }
  beforeEach(async () => {
    _setResolverForTests(async (host) => (host === "other.test" ? ["127.0.0.1"] : ["203.0.113.10"]));
    _setLookupKeepForTests(0);
    app = await serve("app");
    api = await serve("api");
    const run = runWithNetGuard(
      { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] }, written: writtenRules([`http://localhost:${app}/`]), run: true },
      () => startScopedGuardProxy(),
    );
    scope = run.scope;
    guard = (await run.result)!;
  });
  afterEach(async () => {
    _setResolverForTests(null);
    _setLookupKeepForTests(null);
    _setDialForTests(null);
    received.length = 0;
    await closeScope(scope);
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    servers = [];
  });

  const login = (): string => `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
  function get(url: string, headers: http.OutgoingHttpHeaders): Promise<number> {
    const proxy = new URL(guard.proxy.server);
    return new Promise((resolve, reject) => {
      const req = http.request(
        { host: proxy.hostname, port: proxy.port, path: url, agent: false, headers: { host: new URL(url).host, "proxy-authorization": login(), ...headers } },
        (res) => res.resume().on("end", () => resolve(res.statusCode!)),
      );
      req.on("error", reject);
      req.end();
    });
  }
  const image = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "image" };
  const page = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

  it("lets an image of a page here through, and not one of a page elsewhere", async () => {
    const url = `http://127.0.0.1:${api}/x.png`;
    const referer = `http://localhost:${app}/`;
    guard.seen!.note({ method: "GET", url, referer, earlier: [] });
    expect(await get(url, { ...image, referer })).toBe(200);
    guard.seen!.note({ method: "GET", url, referer, earlier: ["http://site.test/hop"] });
    expect(await get(url, { ...image, referer })).toBe(403);
    // What the request itself says of a page elsewhere is enough to refuse it.
    guard.seen!.note({ method: "GET", url, referer, earlier: [] });
    expect(await get(url, { ...image, referer: "http://site.test/" })).toBe(403);
    expect(await get(url, { ...image, origin: "http://site.test" })).toBe(403);
    expect(received).toEqual(["api /x.png"]);
  });

  it("comes back from a sign-in elsewhere to the local server a page here led to, and to no other", async () => {
    const referer = `http://localhost:${app}/`;
    const authorize = `http://127.0.0.1:${api}/authorize`;
    const callback = (port: number): BrowserRequest => ({
      method: "GET",
      url: `http://127.0.0.1:${port}/callback`,
      earlier: ["http://site.test/sign-in"],
      page: "tab",
    });
    guard.seen!.note(callback(api));
    expect(await get(callback(api).url, page)).toBe(403);
    guard.seen!.note({ method: "GET", url: authorize, referer, earlier: [], page: "tab" });
    expect(await get(authorize, { ...page, referer })).toBe(200);
    // Now there is a page of that address, whose own requests go through.
    expect(await get(`http://127.0.0.1:${api}/own`, { ...image, "sec-fetch-site": "same-origin" })).toBe(200);
    guard.seen!.note(callback(api));
    expect(await get(callback(api).url, page)).toBe(200);
    const other = await serve("other");
    guard.seen!.note(callback(other));
    expect(await get(callback(other).url, page)).toBe(403);
    // The next visit starts again.
    guard.beginChain(`http://localhost:${app}/`);
    guard.seen!.note(callback(api));
    expect(await get(callback(api).url, page)).toBe(403);
  });

  it("counts a page under a name that leads here as one of this machine's once a page here opened it, until the name leads elsewhere", async () => {
    const url = `http://other.test:${api}/`;
    const origin = `http://other.test:${api}`;
    const call = `http://127.0.0.1:${api}/called`;
    expect(await get(url, { origin })).toBe(403);
    guard.seen!.note({ method: "GET", url, referer: `http://localhost:${app}/`, earlier: [], page: "tab" });
    expect(await get(url, { referer: `http://localhost:${app}/` })).toBe(200);
    expect(await get(call, { ...image, origin })).toBe(200);
    _setResolverForTests(async () => ["203.0.113.10"]);
    _setDialForTests(() => "127.0.0.1");
    expect(await get(url, {})).toBe(200);
    expect(await get(call, { ...image, origin })).toBe(403);
  });

  it("has no such account in an MCP tool call", async () => {
    const run = runWithNetGuard({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } }, () => startScopedGuardProxy());
    expect((await run.result)!.seen).toBeUndefined();
    await closeScope(run.scope);
  });
});
