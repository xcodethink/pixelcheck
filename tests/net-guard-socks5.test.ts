/**
 * The network guard behind a SOCKS5 proxy.
 *
 * Such a proxy used to be refused: pages elsewhere did not open. The guard
 * now asks it to connect to the address it judged, so what is refused stays
 * refused, and the proxy never gets a name to look up unless
 * PIXELCHECK_UPSTREAM_RESOLVES=1 says so.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { gotoChecked, UpstreamProxyError } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, UNRESOLVED_HERE, type FailedRequest, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { currentNetGuard, failedNotice, runWithNetGuard } from "../src/core/net-guard/scope.js";
import { connectThroughSocks5 } from "../src/core/net-guard/socks5.js";
import { CLOSED_PORT } from "./fixtures/closed-port.js";
import { startSocks5Server, type Socks5Server, type Socks5ServerOptions } from "./fixtures/socks5-server.js";

const real = net.Socket.prototype.connect;

const PUBLIC = "93.184.216.34";
const PUBLIC6 = "2606:2800:220:1:248:1893:25c8:1946";

let guard: GuardProxy | undefined;
let site: http.Server;
let SITE = 0;
const hosts: string[] = [];
const socksServers: Socks5Server[] = [];

beforeEach(async () => {
  hosts.length = 0;
  site = http.createServer((req, res) => {
    hosts.push(req.headers.host ?? "-");
    res.writeHead(200, { "content-type": "text/plain" }).end(`site ${req.url}`);
  });
  SITE = await new Promise((r) => site.listen(0, "127.0.0.1", () => r((site.address() as net.AddressInfo).port)));
  _setResolverForTests(async (host) => {
    if (host === "public.test") return [PUBLIC];
    if (host === "both.test") return [PUBLIC6, PUBLIC];
    if (host === "mixed.test") return ["10.0.0.5", PUBLIC];
    if (host === "inside.test") return ["10.0.0.5"];
    if (host === "here.test") return ["127.0.0.1"];
    if (host === "meta.test") return ["169.254.169.254"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(async () => {
  _setResolverForTests(null);
  vi.useRealTimers();
  await guard?.close();
  guard = undefined;
  await Promise.all(socksServers.splice(0).map((s) => s.close()));
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
});

async function socks(opts: Socks5ServerOptions = {}): Promise<Socks5Server> {
  const server = await startSocks5Server({ dial: () => ({ host: "127.0.0.1", port: SITE }), ...opts });
  socksServers.push(server);
  return server;
}

async function behind(upstream: URL, over: Partial<NetGuardPolicy> = {}): Promise<GuardProxy> {
  guard = await startGuardProxy({ policy: { allowPrivate: false, allowHosts: [], upstream: { https: upstream, http: upstream, noProxy: [] }, ...over } });
  return guard;
}

const auth = (g: GuardProxy): string => `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;

function plain(g: GuardProxy, url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const { hostname, port } = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: hostname, port, path: url, headers: { host: new URL(url).host, "proxy-authorization": auth(g) }, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d)).on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject).end();
  });
}

/** Open a tunnel, send `say`, and return the status and what came back before the other side closed or fell silent. */
function tunnel(g: GuardProxy, place: string, say?: string): Promise<{ status: number; text: string }> {
  const { hostname, port } = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: hostname, port, method: "CONNECT", path: place, headers: { "proxy-authorization": auth(g) }, agent: false });
    req.on("connect", (res, socket, head) => {
      let text = head.toString();
      const done = (): void => {
        socket.destroy();
        resolve({ status: res.statusCode ?? 0, text });
      };
      socket.on("data", (d: Buffer) => (text += d.toString())).on("end", done).on("error", done);
      socket.setTimeout(300, done);
      if (say) socket.write(say);
    });
    req.on("error", reject).end();
  });
}

const GET = "GET /inside HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n";

describe("a page elsewhere, behind a socks5:// proxy", () => {
  it("is asked for at the judged address, for plain http and tunnels, with the page's own Host", async () => {
    const proxy = await socks();
    const g = await behind(proxy.url);
    expect(await plain(g, "http://public.test/a?b=1")).toMatchObject({ status: 200, body: "site /a?b=1" });
    expect((await tunnel(g, "public.test:443", GET)).text).toContain("site /inside");
    expect(proxy.asked).toEqual([`ip4 ${PUBLIC}:80`, `ip4 ${PUBLIC}:443`]);
    expect(hosts).toEqual(["public.test", "public.test"]);
    expect(g.failed).toEqual([]);
  });

  it("opens with a login, whose encoded characters are decoded, and with an empty password", async () => {
    const proxy = await socks({ login: { user: "us@er", pass: "p:w/ü" } });
    const url = new URL(proxy.url);
    url.username = "us@er";
    url.password = "p:w/ü";
    expect((await plain(await behind(url), "http://public.test/")).status).toBe(200);
    await guard!.close();
    const open = await socks({ login: { user: "only", pass: "" } });
    expect((await plain(await behind(new URL(`socks5://only@127.0.0.1:${open.port}`)), "http://public.test/")).status).toBe(200);
    expect([...proxy.logins, ...open.logins]).toEqual(["us@er:p:w/ü", "only:"]);
  });

  it("opens through a proxy that takes no login although one is set", async () => {
    const proxy = await socks();
    expect((await plain(await behind(new URL(`socks5://u:p@127.0.0.1:${proxy.port}`)), "http://public.test/")).status).toBe(200);
    expect(proxy.logins).toEqual([]);
  });

  it.each([1, 3, 4] as const)("opens when the answer comes a byte at a time, with an address of kind %i in it", async (boundAs) => {
    const proxy = await socks({ slowly: true, boundAs, login: { user: "u", pass: "p" } });
    const g = await behind(new URL(`socks5://u:p@127.0.0.1:${proxy.port}`));
    expect((await plain(g, "http://public.test/slow")).body).toBe("site /slow");
    expect((await tunnel(g, "public.test:443", GET)).text).toContain("site /inside");
  });

  it("loses nothing the site sends together with the proxy's answer", async () => {
    const proxy = await socks({ dial: () => undefined, greeting: "220 ready\r\n" });
    expect(await tunnel(await behind(proxy.url), "public.test:25")).toEqual({ status: 200, text: "220 ready\r\n" });
  });

  it("goes to an IPv6 address in all its bytes, and to the site's other address when the proxy cannot reach the first", async () => {
    const proxy = await socks({ answer: (host) => (host.includes(":") ? 4 : undefined) });
    const g = await behind(proxy.url);
    expect((await plain(g, "http://both.test/")).status).toBe(200);
    expect(proxy.asked).toEqual([`ip6 ${PUBLIC6}:80`, `ip4 ${PUBLIC}:80`]);
    expect(g.failed).toEqual([]);
    const direct = await connectThroughSocks5({ host: "127.0.0.1", port: (await socks()).port }, undefined, { host: "[2606:4700::1]", port: 443 }, 1000);
    direct.destroy();
    expect(socksServers.at(-1)!.asked).toEqual(["ip6 2606:4700:0:0:0:0:0:1:443"]);
  });

  it("uses port 1080 when the address names none", async () => {
    const tried: unknown[] = [];
    const connect = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      const [first] = (Array.isArray(args[0]) ? args[0] : args) as [{ host?: string; port?: number }];
      if (first?.host !== "socks.example") return real.apply(this, args as never);
      tried.push(first.port);
      process.nextTick(() => this.destroy(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })));
      return this;
    } as never);
    try {
      expect((await plain(await behind(new URL("socks5://socks.example")), "http://public.test/")).status).toBe(502);
      expect(tried.map(Number)).toEqual([1080]);
    } finally {
      connect.mockRestore();
    }
  });
});

describe("what the guard refuses, behind a socks5:// proxy", () => {
  const places: Array<[string, string]> = [
    ["a private address", "10.0.0.5"],
    ["cloud metadata", "169.254.169.254"],
    ["a link-local address", "169.254.7.7"],
    ["a shared address", "100.64.0.1"],
    ["this machine", "0.0.0.0"],
    ["a private IPv6 address", "[fd00::1]"],
    ["an IPv4 address inside an IPv6 one", "[::ffff:10.0.0.5]"],
    ["a name that leads inside", "inside.test"],
    ["a name that leads to this machine", "here.test"],
    ["a name that leads to metadata", "meta.test"],
  ];
  it.each(places)("%s is refused, and the proxy hears nothing of it", async (_what, host) => {
    for (const upstreamResolves of [false, true]) {
      const proxy = await socks();
      const g = await behind(proxy.url, { upstreamResolves });
      expect((await plain(g, `http://${host}/`)).status, "plain").toBe(403);
      expect((await tunnel(g, `${host}:443`)).status, "tunnel").toBe(403);
      expect(proxy.asked).toEqual([]);
      expect(g.blocked).toHaveLength(2);
      await g.close();
    }
  });

  it("of a name with a private and a public address, the proxy gets the public one alone", async () => {
    const proxy = await socks({ answer: 5 });
    await plain(await behind(proxy.url), "http://mixed.test/");
    expect(proxy.asked).toEqual([`ip4 ${PUBLIC}:80`]);
  });

  it("a name this machine cannot look up is not sent", async () => {
    const proxy = await socks();
    const g = await behind(proxy.url);
    expect((await plain(g, "http://intranet.corp/x")).status).toBe(502);
    expect((await tunnel(g, "intranet.corp:443")).status).toBe(502);
    expect(proxy.asked).toEqual([]);
    expect(g.failed.map((f) => f.reason)).toEqual([UNRESOLVED_HERE, UNRESOLVED_HERE]);
  });

  it("with PIXELCHECK_UPSTREAM_RESOLVES=1 names go to the proxy, for both kinds of request", async () => {
    const proxy = await socks();
    const g = await behind(proxy.url, { upstreamResolves: true });
    expect((await plain(g, "http://intranet.corp/x")).body).toBe("site /x");
    expect((await tunnel(g, "public.test:443", GET)).text).toContain("site /inside");
    expect(proxy.asked).toEqual(["name intranet.corp:80", "name public.test:443"]);
  });

  it("pages on this machine and hosts in NO_PROXY do not go through it", async () => {
    const proxy = await socks();
    const g = await behind(proxy.url, { upstream: { http: proxy.url, https: proxy.url, noProxy: ["intranet.corp"] } });
    g.beginChain(`http://127.0.0.1:${SITE}/`);
    const { hostname, port } = new URL(g.proxy.server);
    const status = await new Promise((resolve, reject) => {
      http
        .get(
          { host: hostname, port, path: `http://127.0.0.1:${SITE}/`, headers: { host: "x", "proxy-authorization": auth(g), "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }, agent: false },
          (res) => resolve(res.resume().statusCode),
        )
        .on("error", reject);
    });
    expect(status).toBe(200);
    await plain(g, "http://intranet.corp/");
    expect(proxy.asked).toEqual([]);
  });
});

describe("a socks5:// proxy that fails", () => {
  const SECRET = "hunter2-secret";
  const withLogin = (port: number): URL => new URL(`socks5://someone:${SECRET}@127.0.0.1:${port}`);

  /** What a caller reads: the page the browser gets, the reply's notice and the navigation's error. */
  async function told(upstream: URL): Promise<{ record: FailedRequest; page: string; notice: string; error: string; ms: number }> {
    const g = await behind(upstream);
    const started = Date.now();
    const page = await plain(g, "http://public.test/");
    const ms = Date.now() - started;
    expect(page.status).toBe(502);
    expect(page.headers["x-pixelcheck-failed"]).toBe("upstream");
    expect((await tunnel(g, "public.test:443")).status).toBe(502);
    const [record, again] = g.failed;
    expect(again).toEqual({ ...record, target: "public.test:443" });
    const frame = {};
    const top = { frame: () => frame, isNavigationRequest: () => true, url: () => "https://public.test/", redirectedFrom: () => null, failure: () => null };
    const { result } = runWithNetGuard({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } }, () => {
      const listeners = new Set<(r: unknown) => void>();
      const fake = {
        mainFrame: () => frame,
        url: () => "about:blank",
        context: () => ({}),
        on: (event: string, fn: (r: unknown) => void) => event === "request" && listeners.add(fn),
        off: (_: string, fn: (r: unknown) => void) => listeners.delete(fn),
        once: () => {},
        removeListener: () => {},
        goto: async () => {
          for (const fn of listeners) fn(top);
          currentNetGuard()!.failed.push({ ...record!, target: "public.test:443" });
          throw new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://public.test/");
        },
      };
      return gotoChecked(fake as never, "https://public.test/").catch((e: unknown) => e);
    });
    const err = await result;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    return { record: record!, page: page.body, notice: failedNotice([record!])!, error: (err as Error).message, ms };
  }

  const cases: Array<[string, Socks5ServerOptions, string, RegExp]> = [
    ["wants a login of another kind", { instead: (s) => s.once("data", () => s.write(Buffer.from([5, 0xff]))) }, "asks for another kind of login than a user name and password", /only with a user name and password/],
    ["does not take the login", { login: { user: "someone", pass: "other" } }, "did not accept the user name and password", /percent-encoded/],
    ["is an HTTP proxy", { instead: (s) => s.once("data", () => s.end("HTTP/1.1 400 Bad Request\r\n\r\n")) }, "did not answer as a SOCKS5 proxy does", /An HTTP proxy is written http:\/\//],
    ["hangs up", { instead: (s) => s.once("data", () => s.end()) }, "closed the connection", /is running and reachable/],
    ["cannot connect", { answer: 1 }, "could not connect there: general failure", /it is the site that it could not reach/],
    ["has rules against the address", { answer: 2 }, "does not allow connecting to this address", /PIXELCHECK_UPSTREAM_RESOLVES=1/],
    ["has no network", { answer: 3 }, "could not connect there: network unreachable", /it is the site that it could not reach/],
    ["finds no host", { answer: 4 }, "could not connect there: host unreachable", /it is the site that it could not reach/],
    ["is refused by the site", { answer: 5 }, "could not connect there: connection refused", /it is the site that it could not reach/],
    ["loses the way", { answer: 6 }, "could not connect there: the connection timed out on its way", /it is the site that it could not reach/],
    ["opens no connections", { answer: 7 }, "does not open connections", /is running and reachable/],
    ["takes only names", { answer: 8 }, "does not take this kind of address", /PIXELCHECK_UPSTREAM_RESOLVES=1/],
    ["makes up an answer", { answer: 99 }, "could not connect there: answer 99", /it is the site that it could not reach/],
  ];
  it.each(cases)("one that %s is named, with what to do, and without its login", async (_what, opts, reason, fix) => {
    const proxy = await socks(opts);
    const { record, page, notice, error } = await told(withLogin(proxy.port));
    expect(record).toMatchObject({ target: "http://public.test/", via: `socks5://127.0.0.1:${proxy.port}`, from: "environment" });
    expect(record.reason).toContain(reason);
    expect(page).toBe(`PixelCheck could not reach public.test: the proxy ${record.reason}.`);
    expect(notice).toContain(`the proxy socks5://127.0.0.1:${proxy.port} (set by HTTPS_PROXY`);
    expect(notice).toMatch(fix);
    expect(error).toContain(`the proxy socks5://127.0.0.1:${proxy.port} ${record.reason}.`);
    expect(error).toMatch(fix);
    for (const text of [JSON.stringify(record), page, notice, error]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("someone");
    }
  });

  it("one that asks for a login when none is set says where to write it", async () => {
    const proxy = await socks({ login: { user: "u", pass: "p" } });
    const { record, notice } = await told(proxy.url);
    expect(record.reason).toBe("asks for a user name and password");
    expect(notice).toContain("socks5://user:password@host:port");
  });

  it("a login too long for the protocol is not sent cut off", async () => {
    const proxy = await socks({ login: { user: "u", pass: "p" } });
    const { record } = await told(new URL(`socks5://${"u".repeat(256)}:p@127.0.0.1:${proxy.port}`));
    expect(record.reason).toContain("255 bytes long at most");
    expect(proxy.logins).toEqual([]);
  });

  it("one that turns a name down is not told to take names", async () => {
    const proxy = await socks({ answer: 2 });
    const g = await behind(proxy.url, { upstreamResolves: true });
    await plain(g, "http://public.test/");
    expect(g.failed[0]!.reason).toBe("does not allow connecting to this name");
    expect(failedNotice(g.failed)).toContain("The proxy was given the name");
  });

  it("one that is not there is named at once", async () => {
    const { record, ms } = await told(withLogin(CLOSED_PORT));
    expect(record.reason).toBe("refused the connection: nothing is listening there");
    expect(ms).toBeLessThan(2_000);
  });

  it("one that takes the connection and says nothing is named within five seconds", async () => {
    const proxy = await socks({ instead: () => {} });
    const { record, ms } = await told(proxy.url);
    expect(record.reason).toBe("did not answer");
    expect(ms).toBeGreaterThan(3_000);
    expect(ms).toBeLessThan(5_000);
  }, 20_000);

  it("a site that takes longer to connect to than the proxy may take to answer still opens", async () => {
    const late = Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]);
    const proxy = await socks({
      instead: (s) =>
        s.once("data", () => {
          s.write(Buffer.from([5, 0]));
          s.once("data", () => setTimeout(() => s.write(late), 5_500));
        }),
    });
    const socket = await connectThroughSocks5({ host: "127.0.0.1", port: proxy.port }, undefined, { host: PUBLIC, port: 80 }, 10_000);
    expect(socket.destroyed).toBe(false);
    socket.destroy();
  }, 20_000);

  it("a site that never answers the proxy is not called the proxy's silence", async () => {
    const proxy = await socks({ instead: (s) => s.once("data", () => s.write(Buffer.from([5, 0]))) });
    await expect(connectThroughSocks5({ host: "127.0.0.1", port: proxy.port }, undefined, { host: PUBLIC, port: 80 }, 1_000)).rejects.toThrow(
      "could not connect there: no answer in 1 seconds",
    );
  });
});

describe("an http:// proxy that cannot be reached", () => {
  it("is named within five seconds as well, for tunnels, plain requests and plain requests by name", async () => {
    // A connection that is never made: the socket stays "connecting".
    const never = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      const [first] = (Array.isArray(args[0]) ? args[0] : args) as [{ port?: number }];
      if (Number(first?.port) === 3128) {
        (this as { connecting: boolean }).connecting = true;
        return this;
      }
      return real.apply(this, args as never);
    } as never);
    try {
      for (const upstreamResolves of [false, true]) {
        const g = await behind(new URL("http://proxy.example:3128"), { upstreamResolves });
        const started = Date.now();
        const [page, open] = await Promise.all([plain(g, "http://public.test/"), tunnel(g, "public.test:443")]);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect([page.status, open.status]).toEqual([502, 502]);
        expect(g.failed.map((f) => f.reason)).toEqual(["did not answer", "did not answer"]);
        await g.close();
      }
    } finally {
      never.mockRestore();
    }
  }, 20_000);
});
