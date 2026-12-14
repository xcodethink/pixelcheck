/**
 * Through an http:// upstream proxy, the network guard sends the address it
 * judged, never the name.
 *
 * It used to judge a name by its own lookup and then hand the proxy the
 * name (`GET http://name/...`, `CONNECT name:443`). The proxy looked the
 * name up again and could get another answer: a private address, a cloud
 * metadata address, or, for a name this machine could not look up at all,
 * whatever the proxy's DNS said. Now the guard opens a tunnel to the
 * address it judged (`CONNECT 93.184.216.34:443`, and `:80` for plain
 * http, with the page's Host header inside), and a name it could not look
 * up is not sent. PIXELCHECK_UPSTREAM_RESOLVES=1 hands the proxy names
 * again, for a proxy that must resolve them itself.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { gotoChecked, UpstreamProxyError } from "../src/core/net-guard/navigation.js";
import { policyFromEnv, type NetGuardPolicy } from "../src/core/net-guard/policy.js";
import {
  _setRequestTimeoutForTests,
  startGuardProxy,
  UNRESOLVED_HERE,
  UPSTREAM_RESOLVES_HINT,
  type FailedRequest,
  type GuardProxy,
} from "../src/core/net-guard/proxy.js";
import { currentNetGuard, failedNotice, runWithNetGuard } from "../src/core/net-guard/scope.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

let g: GuardProxy | undefined;
const servers: net.Server[] = [];
/** Every socket the fake upstreams accepted; a tunnel leaves the server's own tracking once it opens. */
const sockets = new Set<net.Socket>();

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "public.test") return ["93.184.216.34"];
    // A name with a private and a public address: the guard picks the
    // public one, and the proxy must be sent that one.
    if (host === "mixed.test") return ["10.0.0.5", "93.184.216.35"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(async () => {
  _setResolverForTests(null);
  _setRequestTimeoutForTests(null);
  vi.unstubAllEnvs();
  await g?.close();
  g = undefined;
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

function authHeader(guard: GuardProxy): string {
  return `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
}

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

function viaProxy(guard: GuardProxy, url: string): Promise<Reply> {
  const proxy = new URL(guard.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host, "proxy-authorization": authHeader(guard) },
        agent: false,
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error("no answer within 5 s")));
    req.on("error", reject);
    req.end();
  });
}

function connectVia(guard: GuardProxy, hostPort: string): Promise<{ status: number; socket: net.Socket }> {
  const proxy = new URL(guard.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: hostPort,
      headers: { "proxy-authorization": authHeader(guard) },
      agent: false,
    });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on("error", reject);
    req.end();
  });
}

/**
 * A fake http:// upstream proxy. It records the first line of every request
 * and the login it carried; a CONNECT gets `connectAnswer`, and when that is
 * 200 the bytes inside the tunnel go to `inside`, which also sees the first
 * request line and Host header sent through it.
 */
async function fakeUpstream(opts: {
  connectAnswer?: string;
  inside?: (sock: net.Socket, firstChunk: string) => void;
  plain?: http.RequestListener;
}): Promise<{ url: URL; saw: string[]; insideSaw: string[] }> {
  const saw: string[] = [];
  const insideSaw: string[] = [];
  const server = http.createServer((req, res) => {
    saw.push(`${req.method} ${req.url} ${req.headers["proxy-authorization"] ?? "-"}`);
    if (opts.plain) opts.plain(req, res);
    else res.writeHead(200).end("from upstream");
  });
  server.on("connect", (req, socket: net.Socket) => {
    saw.push(`CONNECT ${req.url} ${req.headers["proxy-authorization"] ?? "-"}`);
    socket.on("error", () => socket.destroy());
    const answer = opts.connectAnswer ?? "HTTP/1.1 200 Connection Established\r\n\r\n";
    if (!answer.startsWith("HTTP/1.1 200")) {
      socket.end(answer);
      return;
    }
    socket.write(answer);
    socket.once("data", (d: Buffer) => {
      const text = d.toString("latin1");
      const [line, ...rest] = text.split("\r\n");
      const host = rest.find((h) => /^host:/i.test(h))?.replace(/^host:\s*/i, "") ?? "-";
      const login = rest.some((h) => /^proxy-authorization:/i.test(h)) ? "login" : "no-login";
      insideSaw.push(`${line} host=${host} ${login}`);
      (opts.inside ?? ((s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\nfrom inside")))(socket, text);
    });
  });
  server.on("connection", (sock: net.Socket) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { url: new URL(`http://user:pw@127.0.0.1:${port}`), saw, insideSaw };
}

const LOGIN = `Basic ${Buffer.from("user:pw").toString("base64")}`;

describe("through an http:// upstream, by address", () => {
  it("sends a plain request through a tunnel to the judged address, with the page's Host inside and the login only on the tunnel", async () => {
    const up = await fakeUpstream({});
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, https: up.url, noProxy: [] } }) });
    const res = await viaProxy(g, "http://public.test/a?b=1");
    expect(res.status).toBe(200);
    expect(res.body).toBe("from inside");
    expect(up.saw).toEqual([`CONNECT 93.184.216.34:80 ${LOGIN}`]);
    expect(up.insideSaw).toEqual(["GET /a?b=1 HTTP/1.1 host=public.test no-login"]);
    expect(g.failed).toEqual([]);
  });

  it("opens an https tunnel to the judged address, not the name", async () => {
    const up = await fakeUpstream({});
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, https: up.url, noProxy: [] } }) });
    const t = await connectVia(g, "public.test:443");
    t.socket.destroy();
    expect(t.status).toBe(200);
    expect(up.saw).toEqual([`CONNECT 93.184.216.34:443 ${LOGIN}`]);
  });

  it("sends the public address of a name that also has a private one, for both kinds of request", async () => {
    const up = await fakeUpstream({});
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, https: up.url, noProxy: [] } }) });
    expect((await viaProxy(g, "http://mixed.test/")).body).toBe("from inside");
    const t = await connectVia(g, "mixed.test:443");
    t.socket.destroy();
    expect(up.saw).toEqual([`CONNECT 93.184.216.35:80 ${LOGIN}`, `CONNECT 93.184.216.35:443 ${LOGIN}`]);
    expect(up.insideSaw).toEqual(["GET / HTTP/1.1 host=mixed.test no-login"]);
  });

  it("does not send a name this machine could not look up, and records why", async () => {
    const up = await fakeUpstream({});
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, https: up.url, noProxy: [] } }) });
    const plain = await viaProxy(g, "http://intranet.corp/x");
    expect(plain.status).toBe(502);
    expect(plain.headers["x-pixelcheck-failed"]).toBe("upstream");
    const t = await connectVia(g, "intranet.corp:443");
    t.socket.destroy();
    expect(t.status).toBe(502);
    expect(up.saw).toEqual([]);
    const via = `http://${up.url.host}`;
    expect(g.failed).toEqual([
      { target: "http://intranet.corp/x", via, from: "environment", reason: UNRESOLVED_HERE },
      { target: "intranet.corp:443", via, from: "environment", reason: UNRESOLVED_HERE },
    ]);
    const notice = failedNotice(g.failed)!;
    expect(notice).toContain(`and it ${UNRESOLVED_HERE}, so these addresses were not reached:`);
    expect(notice).toContain(UPSTREAM_RESOLVES_HINT);
  });

  it("records a proxy that will not open a tunnel for a plain request, and does not pass its answer on", async () => {
    const up = await fakeUpstream({
      connectAnswer: "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"corp\"\r\nContent-Length: 0\r\n\r\n",
    });
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, noProxy: [] } }) });
    const plain = await viaProxy(g, "http://public.test/x");
    expect(plain.status).toBe(502);
    expect(plain.headers["x-pixelcheck-failed"]).toBe("upstream");
    expect(plain.headers["proxy-authenticate"]).toBeUndefined();
    expect(g.failed).toEqual([
      { target: "http://public.test/x", via: `http://${up.url.host}`, from: "environment", reason: "answered 407 instead of connecting" },
    ]);
  });

  it("tells a proxy that refuses tunnels to addresses how to have it look names up", async () => {
    const up = await fakeUpstream({ connectAnswer: "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n" });
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, noProxy: [] } }) });
    expect((await viaProxy(g, "http://public.test/x")).status).toBe(502);
    expect(g.failed[0]?.reason).toBe("answered 403 instead of connecting");
    const notice = failedNotice(g.failed)!;
    expect(notice).toContain("opens a tunnel to the address it checked");
    expect(notice).toContain(UPSTREAM_RESOLVES_HINT);
  });

  it("does not offer that hint when the proxy, already given the name, turns the tunnel down", async () => {
    const up = await fakeUpstream({ connectAnswer: "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n" });
    g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up.url, https: up.url, noProxy: [] } }) });
    const t = await connectVia(g, "public.test:443");
    t.socket.destroy();
    expect(t.status).toBe(502);
    expect(up.saw).toEqual([`CONNECT public.test:443 ${LOGIN}`]);
    expect(g.failed[0]?.reason).toBe("answered 403 instead of connecting to this name");
    const notice = failedNotice(g.failed)!;
    expect(notice).toContain("The proxy was given the name, as PIXELCHECK_UPSTREAM_RESOLVES=1 asks, and turned the tunnel down");
    expect(notice).not.toContain("To have the proxy look names up itself");
    expect(notice).not.toContain("opens a tunnel to the address it checked");

    const TOP = { frame: "top" };
    const onRequest: Array<(req: unknown) => void> = [];
    const page = {
      goto: async (url: string) => {
        if (url === "about:blank") return null;
        const req = { url: () => url, isNavigationRequest: () => true, frame: () => TOP, redirectedFrom: () => null };
        for (const fn of onRequest) fn(req);
        currentNetGuard()?.failed.push(g!.failed[0]!);
        throw new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://public.test/");
      },
      on: (event: string, fn: (x: unknown) => void) => {
        if (event === "request") onRequest.push(fn);
      },
      mainFrame: () => TOP,
    };
    const err = (await runWithNetGuard(policy(), () => gotoChecked(page as never, "https://public.test/")).result.catch(
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message).toContain("The proxy was given the name, as PIXELCHECK_UPSTREAM_RESOLVES=1 asks");
    expect(err.message).not.toContain("To have the proxy look names up itself");
  });

  it("does not offer that hint when the proxy wants a login", () => {
    const entry: FailedRequest = { target: "x.test:443", via: "http://p:8080", from: "environment", reason: "answered 407 instead of connecting" };
    expect(failedNotice([entry])).not.toContain("PIXELCHECK_UPSTREAM_RESOLVES");
  });

  it("passes on the site's own 407, which comes through an open tunnel", async () => {
    const up = await fakeUpstream({
      inside: (s) => s.end("HTTP/1.1 407 Site Login\r\nContent-Length: 4\r\nConnection: close\r\n\r\nsite"),
    });
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, noProxy: [] } }) });
    const plain = await viaProxy(g, "http://public.test/x");
    expect(plain.status).toBe(407);
    expect(plain.body).toBe("site");
    expect(plain.headers["x-pixelcheck-failed"]).toBeUndefined();
    expect(g.failed).toEqual([]);
  });

  it("answers 502 for a status code of 000 from the site through the tunnel, and keeps serving", async () => {
    const up = await fakeUpstream({ inside: (s) => s.end("HTTP/1.1 000 X\r\nContent-Length: 2\r\n\r\nhi") });
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, noProxy: [] } }) });
    expect((await viaProxy(g, "http://public.test/x")).status).toBe(502);
    expect((await viaProxy(g, "http://public.test/y")).status).toBe(502);
    expect(up.saw).toHaveLength(2);
  });

  it("does not blame the proxy when the site's answer stalls after the tunnel opened", async () => {
    const up = await fakeUpstream({ inside: (s) => s.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\npartial\r\n") });
    _setRequestTimeoutForTests(200);
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, noProxy: [] } }) });
    const plain = await viaProxy(g, "http://public.test/x");
    expect(plain.status).toBe(200);
    expect(plain.body).toBe("partial");
    expect(g.failed).toEqual([]);
  });

  it("does not blame the proxy when the site closes the tunnel without answering", async () => {
    const up = await fakeUpstream({ inside: (s) => s.destroy() });
    g = await startGuardProxy({ policy: policy({ upstream: { http: up.url, noProxy: [] } }) });
    const plain = await viaProxy(g, "http://public.test/x");
    expect(plain.status).toBe(502);
    expect(plain.headers["x-pixelcheck-failed"]).toBeUndefined();
    expect(g.failed).toEqual([]);
  });

  it("sends a login with a stray % as written on the tunnel", async () => {
    const up = await fakeUpstream({});
    const odd = new URL(`http://us%er:p%zz@${up.url.host}`);
    g = await startGuardProxy({ policy: policy({ upstream: { http: odd, noProxy: [] } }) });
    expect((await viaProxy(g, "http://public.test/x")).body).toBe("from inside");
    expect(up.saw).toEqual([`CONNECT 93.184.216.34:80 Basic ${Buffer.from("us%er:p%zz").toString("base64")}`]);
  });

  it("names the proxy, not the page, when navigation to a name it could not look up fails", async () => {
    const failed: FailedRequest = { target: "intranet.corp:443", via: "http://p:8080", from: "environment", reason: UNRESOLVED_HERE };
    const TOP = { frame: "top" };
    const onRequest: Array<(req: unknown) => void> = [];
    const page = {
      goto: async (url: string) => {
        if (url === "about:blank") return null;
        const req = { url: () => url, isNavigationRequest: () => true, frame: () => TOP, redirectedFrom: () => null };
        for (const fn of onRequest) fn(req);
        currentNetGuard()?.failed.push(failed);
        throw new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://intranet.corp/");
      },
      on: (event: string, fn: (x: unknown) => void) => {
        if (event === "request") onRequest.push(fn);
      },
      mainFrame: () => TOP,
    };
    const err = (await runWithNetGuard(policy(), () => gotoChecked(page as never, "https://intranet.corp/")).result.catch(
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message.split("\n")[0]).toBe(`Could not open https://intranet.corp/: the proxy http://p:8080 ${UNRESOLVED_HERE}.`);
    expect(err.message).toContain(UPSTREAM_RESOLVES_HINT);
  });
});

describe("PIXELCHECK_UPSTREAM_RESOLVES=1", () => {
  it("is read from the environment, and only 1 turns it on", () => {
    vi.stubEnv("PIXELCHECK_UPSTREAM_RESOLVES", "1");
    expect(policyFromEnv().upstreamResolves).toBe(true);
    vi.stubEnv("PIXELCHECK_UPSTREAM_RESOLVES", "true");
    expect(policyFromEnv().upstreamResolves).toBe(false);
    vi.stubEnv("PIXELCHECK_UPSTREAM_RESOLVES", "");
    expect(policyFromEnv().upstreamResolves).toBe(false);
  });

  it("hands the proxy the name, for plain requests and tunnels, including a name this machine could not look up", async () => {
    const up = await fakeUpstream({});
    g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up.url, https: up.url, noProxy: [] } }) });
    expect((await viaProxy(g, "http://public.test/a")).body).toBe("from upstream");
    expect((await viaProxy(g, "http://intranet.corp/b")).body).toBe("from upstream");
    const t = await connectVia(g, "intranet.corp:443");
    t.socket.destroy();
    expect(t.status).toBe(200);
    expect(up.saw).toEqual([
      `GET http://public.test/a ${LOGIN}`,
      `GET http://intranet.corp/b ${LOGIN}`,
      `CONNECT intranet.corp:443 ${LOGIN}`,
    ]);
  });

  it("still refuses a name the guard resolved to a private address", async () => {
    _setResolverForTests(async () => ["10.0.0.5"]);
    const up = await fakeUpstream({});
    g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up.url, https: up.url, noProxy: [] } }) });
    expect((await viaProxy(g, "http://inside.test/")).status).toBe(403);
    const t = await connectVia(g, "inside.test:443");
    t.socket.destroy();
    expect(t.status).toBe(403);
    expect(up.saw).toEqual([]);
  });
});
