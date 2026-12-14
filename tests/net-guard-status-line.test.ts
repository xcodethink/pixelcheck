/**
 * The network guard passes a site's answer back to the browser. A site
 * writes its own status line, and Node reads some it will not write (a code
 * of 000, a reason with a control character); passed on as they were, they
 * threw outside any handler and stopped the process running the guard. Now
 * a code outside 100-599 is answered with 502, and a reason Node cannot
 * write is left out. A
 * login in the upstream proxy URL with a stray `%` threw the same way and
 * left the request without an answer.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { _setDialForTests, startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";

/** A public test address the guard opens; connections to it go to the local test servers. */
const SITE = "203.0.113.10";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

let g: GuardProxy | undefined;
const servers: net.Server[] = [];

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "public.test") return ["93.184.216.34"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  await g?.close();
  g = undefined;
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

function authHeader(guard: GuardProxy): string {
  return `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
}

function viaProxy(
  guard: GuardProxy,
  url: string,
): Promise<{ status: number; reason: string | undefined; body: string }> {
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
        res.on("end", () => resolve({ status: res.statusCode ?? 0, reason: res.statusMessage, body }));
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error("no answer within 5 s")));
    req.on("error", reject);
    req.end();
  });
}

/** A server on 127.0.0.1 that answers every request with `raw`, byte for byte. */
async function rawServer(raw: string): Promise<number> {
  const s = net.createServer((sock) => {
    sock.on("error", () => sock.destroy());
    sock.once("data", () => sock.end(Buffer.from(raw, "latin1")));
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return (s.address() as net.AddressInfo).port;
}

const ZERO = "HTTP/1.1 000 X\r\nContent-Length: 2\r\n\r\nhi";
const CONTROL = "HTTP/1.1 200 OK\x01\r\nContent-Length: 2\r\n\r\nhi";

describe("a status line the guard cannot write", () => {
  it("answers 502 for a status code of 000 from the site, and keeps serving", async () => {
    const bad = await rawServer(ZERO);
    const good = await rawServer("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    const first = await viaProxy(g, `http://${SITE}:${bad}/x`);
    expect(first.status).toBe(502);
    expect(first.body).toContain("status line is not valid HTTP");
    const second = await viaProxy(g, `http://${SITE}:${good}/y`);
    expect(second.status).toBe(200);
    expect(second.body).toBe("ok");
  });

  it("answers 502 for a status code of 000 through an upstream proxy", async () => {
    const up = await rawServer(ZERO);
    g = await startGuardProxy({
      policy: policy({ upstreamResolves: true, upstream: { http: new URL(`http://127.0.0.1:${up}`), noProxy: [] } }),
    });
    const r = await viaProxy(g, "http://public.test/x");
    expect(r.status).toBe(502);
    expect(r.body).toContain("status line is not valid HTTP");
  });

  it("passes the page on without a reason it cannot write, and keeps serving", async () => {
    const bad = await rawServer(CONTROL);
    const good = await rawServer("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    const first = await viaProxy(g, `http://${SITE}:${bad}/x`);
    expect(first.status).toBe(200);
    expect(first.reason).toBe("OK");
    expect(first.body).toBe("hi");
    const second = await viaProxy(g, `http://${SITE}:${good}/y`);
    expect(second.status).toBe(200);
  });

  it("passes the page on without a reason it cannot write, through an upstream proxy", async () => {
    const up = await rawServer(CONTROL);
    g = await startGuardProxy({
      policy: policy({ upstreamResolves: true, upstream: { http: new URL(`http://127.0.0.1:${up}`), noProxy: [] } }),
    });
    const r = await viaProxy(g, "http://public.test/x");
    expect(r.status).toBe(200);
    expect(r.body).toBe("hi");
  });

  it("passes a valid status line on as it came, reason included", async () => {
    const port = await rawServer("HTTP/1.1 201 Made It\r\nContent-Length: 2\r\n\r\nhi");
    _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    const r = await viaProxy(g, `http://${SITE}:${port}/x`);
    expect(r.status).toBe(201);
    expect(r.reason).toBe("Made It");
    expect(r.body).toBe("hi");
  });
});

describe("an upstream login with a stray %", () => {
  it("sends the login as written, so the request gets the proxy's answer", async () => {
    const seen: Array<string | undefined> = [];
    const upstream = http.createServer((req, res) => {
      seen.push(req.headers["proxy-authorization"]);
      res.writeHead(200, { "content-type": "text/plain" }).end("from upstream");
    });
    servers.push(upstream);
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const port = (upstream.address() as net.AddressInfo).port;
    const up = new URL(`http://us%er:p%zz@127.0.0.1:${port}`);
    g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up, noProxy: [] } }) });
    const r = await viaProxy(g, "http://public.test/x");
    expect(r.status).toBe(200);
    expect(r.body).toBe("from upstream");
    expect(seen).toEqual([`Basic ${Buffer.from("us%er:p%zz").toString("base64")}`]);
  });
});
