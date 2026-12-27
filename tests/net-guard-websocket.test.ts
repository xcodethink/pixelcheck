/**
 * A WebSocket that a browser sends to the network guard's proxy as a plain
 * request with an `Upgrade`, and not through a tunnel: WebKit does so for
 * `ws://` on macOS and Windows. The same rules hold as for one in a tunnel.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { _setDialForTests, startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] }, ...over });
const listen = (server: net.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));

let site: http.Server;
let port = 0;
/** The handshakes the site got. */
let asked: Array<{ url: string | undefined; headers: http.IncomingHttpHeaders }> = [];
/** What came at the site on a connection after its handshake. */
let after = "";
/** How the site answers a handshake. */
let answer: (socket: Duplex) => void;
let guard: GuardProxy | undefined;
const open = new Set<Duplex>();

const ACCEPT = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: abc=\r\n\r\n";

beforeEach(async () => {
  asked = [];
  after = "";
  answer = (socket) => {
    // The first bytes come right with the answer, and the rest is echoed.
    socket.write(`${ACCEPT}hello `);
    socket.on("data", (data) => socket.write(data));
  };
  site = http.createServer((_req, res) => res.end("plain"));
  site.on("upgrade", (req, socket) => {
    asked.push({ url: req.url, headers: req.headers });
    socket.on("error", () => undefined);
    socket.on("data", (data) => (after += data));
    answer(socket);
  });
  site.on("connection", (socket) => open.add(socket));
  port = await listen(site);
  _setResolverForTests(async (host) => {
    if (host === "site.test") return ["203.0.113.10"];
    if (host === "inside.test") return ["10.0.0.5"];
    throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  });
  _setDialForTests((address) => (address === "203.0.113.10" ? "127.0.0.1" : address));
});
afterEach(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  await guard?.close();
  guard = undefined;
  for (const socket of open) socket.destroy();
  open.clear();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});

interface Reply {
  status: number | undefined;
  headers: http.IncomingHttpHeaders;
  /** The open WebSocket, with what the site sent. */
  socket?: Duplex;
  text: () => string;
}

/** Ask the guard for a WebSocket at `url`, as WebKit does. */
function connect(url: string, { origin = "http://site.test", signedIn = true, upgrade = "websocket", byPath = false } = {}): Promise<Reply> {
  const proxy = guard!.proxy;
  const at = new URL(proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: at.hostname,
      port: at.port,
      path: byPath ? url.replace(/^ws:\/\/[^/]+/, "") : url,
      headers: {
        Host: new URL(url).host,
        Origin: origin,
        Connection: "Upgrade",
        Upgrade: upgrade,
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version": "13",
        ...(signedIn ? { "Proxy-Authorization": `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}` } : {}),
      },
    });
    req.on("error", reject);
    req.on("response", (res) => {
      let text = "";
      res.on("data", (d) => (text += d)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: () => text }));
    });
    req.on("upgrade", (res, socket, head) => {
      let text = String(head);
      open.add(socket);
      socket.on("data", (d) => (text += d));
      resolve({ status: res.statusCode, headers: res.headers, socket, text: () => text });
    });
    req.end();
  });
}

const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("a WebSocket sent to the guard without a tunnel", () => {
  it("is carried to the site and back", async () => {
    guard = await startGuardProxy({ policy: policy() });
    const r = await connect(`ws://site.test:${port}/live?room=1`);
    expect(r.status).toBe(101);
    expect(r.headers["sec-websocket-accept"]).toBe("abc=");
    r.socket!.write("there");
    await until(() => r.text().length >= 11);
    expect(r.text()).toBe("hello there");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      url: "/live?room=1",
      headers: { host: `site.test:${port}`, origin: "http://site.test", upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13" },
    });
    // The guard's own password is not the site's business.
    expect(asked[0]!.headers["proxy-authorization"]).toBeUndefined();
    expect(guard.blocked).toEqual([]);
  });

  it("ends when either side does", async () => {
    guard = await startGuardProxy({ policy: policy() });
    const r = await connect(`ws://site.test:${port}/`);
    let ended = false;
    r.socket!.on("close", () => (ended = true));
    for (const socket of open) if (socket !== r.socket) socket.destroy();
    await until(() => ended);
    expect(ended).toBe(true);
  });

  it("reaches this machine only from a page of this machine", async () => {
    guard = await startGuardProxy({ policy: policy() });
    expect((await connect(`ws://localhost:${port}/hmr`, { origin: "http://127.0.0.1:3000" })).status).toBe(101);
    for (const origin of ["https://site.test", "null"]) {
      const r = await connect(`ws://127.0.0.1:${port}/hmr`, { origin });
      expect(r.status).toBe(403);
      expect(r.headers["x-pixelcheck-blocked"]).toBe("loopback");
    }
    expect(asked).toHaveLength(1);
    expect(guard.blocked).toEqual(Array(2).fill({ target: `127.0.0.1:${port}`, cls: "loopback", address: "127.0.0.1" }));
  });

  it("reaches no private address, nor this machine when that is off", async () => {
    guard = await startGuardProxy({ policy: policy({ blockLoopback: true }) });
    expect((await connect("ws://inside.test/")).status).toBe(403);
    expect((await connect("ws://169.254.169.254/")).status).toBe(403);
    expect((await connect(`ws://localhost:${port}/`, { origin: `http://localhost:${port}` })).status).toBe(403);
    expect(guard.blocked.map(({ target }) => target)).toEqual(["inside.test:80", "169.254.169.254:80", `localhost:${port}`]);
    expect(asked).toEqual([]);
  });

  it("may be asked for by its path alone, as WebKit does on Windows, under the same rules", async () => {
    guard = await startGuardProxy({ policy: policy() });
    const r = await connect(`ws://site.test:${port}/live?room=1`, { byPath: true });
    expect(r.status).toBe(101);
    expect(asked[0]).toMatchObject({ url: "/live?room=1", headers: { host: `site.test:${port}` } });
    expect((await connect(`ws://127.0.0.1:${port}/hmr`, { byPath: true })).status).toBe(403);
    expect((await connect("ws://inside.test/", { byPath: true })).status).toBe(403);
    expect((await connect(`ws://site.test:${port}/live`, { byPath: true, signedIn: false })).status).toBe(407);
    expect(asked).toHaveLength(1);
    expect(guard.blocked.map(({ target }) => target)).toEqual([`127.0.0.1:${port}`, "inside.test:80"]);
  });

  it("needs the guard's password", async () => {
    guard = await startGuardProxy({ policy: policy() });
    const r = await connect(`ws://site.test:${port}/`, { signedIn: false });
    expect(r.status).toBe(407);
    expect(r.headers["proxy-authenticate"]).toMatch(/^Basic /);
    expect(asked).toEqual([]);
  });

  it("gets the status of a site that does not take it, and the connection is not used again", async () => {
    guard = await startGuardProxy({ policy: policy() });
    answer = (socket) => void socket.write("HTTP/1.1 404 Not Found\r\nX-PixelCheck-Blocked: private\r\nContent-Length: 4\r\n\r\ngone");
    const at = new URL(guard.proxy.server);
    const socket = net.connect(Number(at.port), at.hostname);
    open.add(socket);
    let got = "";
    let closed = false;
    socket.on("data", (d) => (got += d)).on("close", () => (closed = true)).on("error", () => undefined);
    const password = Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64");
    const head = (what: string, more: string): string => `GET ${what} HTTP/1.1\r\nHost: site.test:${port}\r\nProxy-Authorization: Basic ${password}\r\n${more}\r\n`;
    socket.write(head(`ws://site.test:${port}/`, "Connection: Upgrade\r\nUpgrade: websocket\r\n"));
    await until(() => got !== "");
    socket.write(head("http://10.0.0.5/", ""));
    await until(() => closed);
    expect(got).toMatch(/^HTTP\/1\.1 404 /);
    expect(got).toMatch(/connection: close/i);
    expect(got).not.toMatch(/x-pixelcheck/i);
    expect(closed).toBe(true);
    expect(after).toBe("");
  });

  it("fails when the site does not answer, or answers with what is no answer", async () => {
    guard = await startGuardProxy({ policy: policy({ idleLimitMs: 200 }) });
    for (const say of [() => undefined, (socket: Duplex) => void socket.destroy(), (socket: Duplex) => void socket.write("nonsense\r\n\r\n")]) {
      answer = say;
      expect((await connect(`ws://site.test:${port}/`)).status).toBe(502);
    }
    expect((await connect("ws://nowhere.test/")).status).toBe(502);
  });

  it("goes through the proxy this machine uses, to the address the guard judged", async () => {
    const tunnels: string[] = [];
    const upstream = http.createServer();
    upstream.on("connect", (req, socket: Duplex) => {
      tunnels.push(req.url ?? "");
      const remote = net.connect(port, "127.0.0.1");
      for (const s of [socket, remote]) open.add(s.on("error", () => undefined));
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      remote.pipe(socket);
      socket.pipe(remote);
    });
    const via = await listen(upstream);
    try {
      guard = await startGuardProxy({ policy: policy({ upstream: { http: new URL(`http://127.0.0.1:${via}`), noProxy: [] } }) });
      const r = await connect(`ws://site.test:${port}/live`);
      await until(() => r.text() !== "");
      expect([r.status, r.text()]).toEqual([101, "hello "]);
      expect(tunnels).toEqual([`203.0.113.10:${port}`]);
      expect(asked[0]!.url).toBe("/live");
    } finally {
      await guard?.close();
      for (const socket of open) socket.destroy();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it("is the only protocol a request can change to", async () => {
    guard = await startGuardProxy({ policy: policy() });
    expect((await connect(`http://site.test:${port}/`, { upgrade: "h2c" })).status).toBe(501);
    expect(asked).toEqual([]);
  });
});
