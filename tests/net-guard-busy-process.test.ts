/**
 * The network guard reaching `localhost` while its process is busy.
 *
 * `localhost` is two addresses, and Node gives each 250 ms before it tries
 * the next. A process that is busy for longer finds that time over before
 * it has looked whether the connection was made: it dropped a connection
 * the server on this machine had accepted, tried the other address, where
 * nothing listens, and the page failed with a 502.
 */
import * as diagnostics from "node:diagnostics_channel";
import * as dns from "node:dns";
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";

const OWN = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };

let g: GuardProxy | undefined;
let local: http.Server;
let port = 0;
const tunnels: net.Socket[] = [];
/** How many connections were left waiting that way. */
let attempts = 0;

/**
 * The order Node gives the two addresses in. A busy process drops the
 * connection to the first of them; the server listens on the IPv4 one, and
 * some machines list ::1 first, so the tests put the IPv4 one first.
 */
const order = dns.getDefaultResultOrder();

/** Do nothing else for 300 ms right after a connection to `localhost` has been started. */
function getBusy(message: unknown): void {
  const { socket } = message as { socket: net.Socket };
  // Not once: where `localhost` is IPv6 first, the IPv4 address is the second attempt.
  socket.on("connectionAttempt", (_address: string, _port: number, family: number) => {
    if (family !== 4) return;
    setImmediate(() => {
      attempts++;
      const until = performance.now() + 300;
      while (performance.now() < until);
    });
  });
}

beforeEach(async () => {
  dns.setDefaultResultOrder("ipv4first");
  _setResolverForTests(async (host) => {
    if (host === "public.test") return ["93.184.216.34"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
  // Answers a page, and as a proxy: a plain request for another site, and a tunnel.
  local = http.createServer((req, res) => res.writeHead(200, { connection: "close" }).end(`hello ${req.url}`));
  local.on("connect", (_req, socket: net.Socket) => {
    tunnels.push(socket);
    socket.on("error", () => socket.destroy());
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    socket.once("data", () => socket.end("HTTP/1.1 200 OK\r\ncontent-length: 8\r\nconnection: close\r\n\r\ntunneled"));
  });
  await new Promise<void>((r) => local.listen(0, "127.0.0.1", () => r()));
  port = (local.address() as net.AddressInfo).port;
  attempts = 0;
});

afterEach(async () => {
  diagnostics.unsubscribe("net.client.socket", getBusy);
  dns.setDefaultResultOrder(order);
  _setResolverForTests(null);
  await g?.close();
  g = undefined;
  for (const socket of tunnels.splice(0)) socket.destroy();
  local.closeAllConnections();
  await new Promise<void>((r) => local.close(() => r()));
});

async function guard(upstream?: URL, upstreamResolves = false): Promise<GuardProxy> {
  const policy: NetGuardPolicy = {
    allowPrivate: false,
    allowHosts: [],
    upstream: upstream ? { http: upstream, https: upstream, noProxy: [] } : { noProxy: [] },
    upstreamResolves,
  };
  return startGuardProxy({ policy });
}

function headers(proxy: GuardProxy, host: string): http.OutgoingHttpHeaders {
  const login = Buffer.from(`${proxy.proxy.username}:${proxy.proxy.password}`).toString("base64");
  return { host, "proxy-authorization": `Basic ${login}`, ...OWN };
}

function get(proxy: GuardProxy, url: string): Promise<{ status: number; body: string }> {
  const at = new URL(proxy.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: at.hostname, port: Number(at.port), path: url, headers: headers(proxy, new URL(url).host), agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function connect(proxy: GuardProxy, target: string): Promise<number> {
  const at = new URL(proxy.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: at.hostname, port: Number(at.port), method: "CONNECT", path: target, headers: headers(proxy, target), agent: false });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("a busy process", () => {
  it("still opens a page on localhost", async () => {
    g = await guard();
    diagnostics.subscribe("net.client.socket", getBusy);
    expect(await get(g, `http://localhost:${port}/dev`)).toEqual({ status: 200, body: "hello /dev" });
    // The test's own connection to the guard, and the guard's to the page.
    expect(attempts).toBe(2);
  });

  it("still reaches a proxy on localhost, for a tunnel and for a page by name", async () => {
    const upstream = new URL(`http://localhost:${port}`);
    g = await guard(upstream);
    diagnostics.subscribe("net.client.socket", getBusy);
    expect(await connect(g, "public.test:443")).toBe(200);
    expect(await get(g, "http://public.test/x")).toEqual({ status: 200, body: "tunneled" });
    await g.close();
    g = await guard(upstream, true);
    expect(await get(g, "http://public.test/y")).toEqual({ status: 200, body: "hello http://public.test/y" });
    expect(attempts).toBe(6);
  });
});
