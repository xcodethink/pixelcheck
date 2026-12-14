/**
 * PIXELCHECK_ALLOW_PRIVATE=1 opens private networks, not this machine.
 *
 * It used to open every address of this machine as well. Any page could
 * then point a name of its own at 127.0.0.1 (DNS rebinding) and read every
 * local port, which the chain rules exist to stop. People set it mostly to
 * open `localhost`, which now opens without it. This machine now goes by
 * the chain rules under every setting, and 0.0.0.0 and [::] never open.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests, judgeHost } from "../src/core/net-guard/judge.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { assertSafeUrlResolved, UnsafeUrlError } from "../src/core/url-guard.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

const ADDRESSES: Record<string, string> = {
  "rebind.test": "127.0.0.1",
  "zero.test": "0.0.0.0",
  "inside.test": "10.0.0.5",
};

let g: GuardProxy | undefined;
let server: net.Server | undefined;
/** Connections the local server saw, and the request lines it read. */
let seen: string[] = [];

beforeEach(async () => {
  _setResolverForTests(async (host) => {
    const address = ADDRESSES[host];
    if (address) return [address];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
  seen = [];
  server = net.createServer((sock) => {
    seen.push("connection");
    sock.on("error", () => sock.destroy());
    sock.once("data", (d) => {
      seen.push(d.toString("latin1").split("\r\n")[0] ?? "");
      sock.end("HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecret");
    });
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
});
afterEach(async () => {
  _setResolverForTests(null);
  vi.unstubAllEnvs();
  await g?.close();
  g = undefined;
  await new Promise<void>((r) => server!.close(() => r()));
});

const port = (): number => (server!.address() as net.AddressInfo).port;

function authHeader(guard: GuardProxy): string {
  return `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
}

function viaProxy(guard: GuardProxy, url: string, extra: http.OutgoingHttpHeaders = {}): Promise<number> {
  const proxy = new URL(guard.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host, "proxy-authorization": authHeader(guard), ...extra },
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error("no answer within 5 s")));
    req.on("error", reject);
    req.end();
  });
}

function connectVia(guard: GuardProxy, hostPort: string): Promise<number> {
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
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.setTimeout(5000, () => req.destroy(new Error("no answer within 5 s")));
    req.on("error", reject);
    req.end();
  });
}

describe("PIXELCHECK_ALLOW_PRIVATE and this machine", () => {
  it("judges a name that resolves to this machine as refused, and still opens a private network", async () => {
    const p = policy({ allowPrivate: true });
    expect(await judgeHost(p, "rebind.test", 3000)).toEqual({ allow: false, cls: "loopback", address: "127.0.0.1" });
    expect(await judgeHost(p, "zero.test", 3000)).toEqual({ allow: false, cls: "unspecified", address: "0.0.0.0" });
    expect(await judgeHost(p, "inside.test", 3000)).toEqual({ allow: true, address: "10.0.0.5" });
  });

  it("does not let a page's own name, pointed at 127.0.0.1, reach a local port", async () => {
    g = await startGuardProxy({ policy: policy({ allowPrivate: true }) });
    const url = `http://rebind.test:${port()}/secret`;
    // Over plain http Chromium sends such a name no Fetch Metadata; the
    // guard must refuse it however the request is marked.
    expect(await viaProxy(g, url)).toBe(403);
    expect(await viaProxy(g, url, { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" })).toBe(403);
    expect(await connectVia(g, `rebind.test:${port()}`)).toBe(403);
    expect(seen).toEqual([]);
    expect(g.blocked.map((b) => b.cls)).toEqual(["loopback", "loopback", "loopback"]);
  });

  it("does not open 0.0.0.0, by address or by name", async () => {
    g = await startGuardProxy({ policy: policy({ allowPrivate: true }) });
    expect(await viaProxy(g, `http://0.0.0.0:${port()}/`)).toBe(403);
    expect(await viaProxy(g, `http://zero.test:${port()}/`)).toBe(403);
    expect(await connectVia(g, `0.0.0.0:${port()}`)).toBe(403);
    expect(seen).toEqual([]);
  });

  it("still lets the page the tool opened reach its own server under localhost", async () => {
    g = await startGuardProxy({ policy: policy({ allowPrivate: true }) });
    g.beginChain(`http://localhost:${port()}/`);
    const own = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
    expect(await viaProxy(g, `http://localhost:${port()}/api`, own)).toBe(200);
    expect(seen).toEqual(["connection", "GET /api HTTP/1.1"]);
  });

  it("refuses those addresses before a browser starts, and still opens private and localhost pages", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "1");
    await expect(assertSafeUrlResolved("http://rebind.test:3000/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertSafeUrlResolved("http://zero.test:3000/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertSafeUrlResolved("http://0.0.0.0:3000/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertSafeUrlResolved("http://[::]:3000/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertSafeUrlResolved("http://inside.test/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("http://10.0.0.5:8080/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("http://localhost:3000/")).resolves.toBeUndefined();
  });
});
