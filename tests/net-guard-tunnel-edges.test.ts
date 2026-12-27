/**
 * The network guard's proxy when a client or a site does not behave: one
 * that has no password, says nothing readable, sends early or in pieces, or
 * leaves while the guard is still connecting.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { _setDialForTests, byNameFailure, startGuardProxy, whenConnected, type GuardProxy } from "../src/core/net-guard/proxy.js";

const PUBLIC = "203.0.113.10";
const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] }, ...over });

let guard: GuardProxy;
/** A server that echoes what it gets, and notes it. */
let site: net.Server;
let port = 0;
let connections = 0;
/** The connections the site still has. */
let live = new Set<net.Socket>();
let received = "";
/** What the site says as soon as a connection is there. */
let greeting = "";
let lookup: () => Promise<void> = async () => {};
const open = new Set<net.Socket>();

const listen = (server: net.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
};

beforeEach(async () => {
  connections = 0;
  const here = (live = new Set());
  received = greeting = "";
  lookup = async () => {};
  site = net.createServer((socket) => {
    connections++;
    open.add(socket);
    here.add(socket);
    socket.on("error", () => undefined).on("close", () => here.delete(socket));
    if (greeting) socket.write(greeting);
    socket.on("data", (d) => {
      received += d.toString("latin1");
      socket.write(d);
    });
  });
  port = await listen(site);
  _setResolverForTests(async (host) => {
    await lookup();
    if (host === "site.test") return [PUBLIC];
    throw Object.assign(new Error("not found"), { code: "ENOTFOUND" });
  });
  _setDialForTests((address) => (address === PUBLIC ? "127.0.0.1" : address));
  guard = await startGuardProxy({ policy: policy() });
});
afterEach(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  await guard.close();
  for (const socket of open) socket.destroy();
  open.clear();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});

const login = (): string => `Proxy-Authorization: Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}\r\n`;

/** A connection to the guard that sends `bytes` at once. */
function say(bytes: string): { socket: net.Socket; text: () => string; closed: () => boolean } {
  const { hostname, port: at } = new URL(guard.proxy.server);
  const socket = net.connect(Number(at), hostname);
  let text = "";
  let closed = false;
  open.add(socket);
  socket.on("data", (d) => (text += d.toString("latin1"))).on("error", () => undefined).on("close", () => (closed = true));
  socket.write(bytes, "latin1");
  return { socket, text: () => text, closed: () => closed };
}
const connect = (place: string, headers = login(), behind = ""): string => `CONNECT ${place} HTTP/1.1\r\nHost: ${place}\r\n${headers}\r\n${behind}`;

describe("a client of the guard", () => {
  it("gets no tunnel without the guard's password, or with another one", async () => {
    for (const headers of ["", `Proxy-Authorization: Basic ${Buffer.from("pc:guess").toString("base64")}\r\n`]) {
      const c = say(connect(`site.test:${port}`, headers, "hello"));
      await until(c.closed);
      expect(c.text()).toMatch(/^HTTP\/1\.1 407 /);
      expect(c.text()).toContain("Proxy-Authenticate: ");
    }
    expect(connections).toBe(0);
  });

  it("is told that an address it cannot read is a bad request", async () => {
    for (const bytes of [connect("site.test:99999"), `GET /page HTTP/1.1\r\nHost: x\r\n${login()}\r\n`, `GET https://site.test/ HTTP/1.1\r\nHost: x\r\n${login()}Connection: close\r\n\r\n`]) {
      const c = say(bytes);
      await until(() => c.text().includes("\r\n\r\n"));
      expect(c.text(), bytes.split("\r\n")[0]).toMatch(/^HTTP\/1\.1 400 /);
    }
    const socket = say(`GET /chat HTTP/1.1\r\nHost: no name\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${login()}\r\n`);
    await until(socket.closed);
    expect(socket.text()).toMatch(/^HTTP\/1\.1 400 /);
    expect(connections).toBe(0);
  });

  it("may send right behind its request for a tunnel", async () => {
    const c = say(connect(`site.test:${port}`, login(), "early "));
    await until(() => c.text().includes("early "));
    expect(c.text()).toBe("HTTP/1.1 200 Connection Established\r\n\r\nearly ");
    c.socket.write("late");
    await until(() => received.length >= 10);
    expect(received).toBe("early late");
  });

  it.each([
    ["a tunnel", () => connect(`site.test:${port}`)],
    ["a WebSocket", () => `GET ws://site.test:${port}/ HTTP/1.1\r\nHost: site.test\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${login()}\r\n`],
  ])("that asks for %s and is gone when the guard has looked the name up is not spoken for at the site", async (_what, bytes) => {
    let asked = false;
    let found = (): void => {};
    lookup = () =>
      new Promise((resolve) => {
        asked = true;
        found = resolve;
      });
    const c = say(bytes());
    await until(() => asked);
    c.socket.resetAndDestroy();
    await new Promise((r) => setTimeout(r, 50));
    found();
    await until(() => connections > 0 && live.size === 0);
    expect(connections).toBe(1);
    expect(live.size, "connections the site still has").toBe(0);
    expect(received).toBe("");
  });
});

describe("a tunnel to this machine, which is read before it is opened", () => {
  const head = (origin: string): string[] => ["GET /hmr HTTP/1.1\r\nHost: localhost\r\n", "no colon here\r\nUpgrade: websocket\r\n", `Origin: ${origin}\r\n`, "\r\n"];

  it("opens for a page of this machine, also when what it asks for comes in pieces", async () => {
    const c = say(connect(`localhost:${port}`));
    await until(() => c.text().includes("200"));
    for (const piece of head("http://127.0.0.1:3000")) {
      expect(connections).toBe(0);
      c.socket.write(piece);
      await new Promise((r) => setTimeout(r, 20));
    }
    await until(() => received.endsWith("\r\n\r\n"));
    expect(received).toBe(head("http://127.0.0.1:3000").join(""));
    expect(guard.blocked).toEqual([]);
  });

  it("stays closed, and is reported, when the last piece names a page elsewhere", async () => {
    const c = say(connect(`localhost:${port}`));
    await until(() => c.text().includes("200"));
    for (const piece of head("https://site.test")) c.socket.write(piece);
    await until(c.closed);
    expect(connections).toBe(0);
    expect(guard.blocked).toEqual([{ target: `localhost:${port}`, cls: "loopback" }]);
  });

  it("is closed when it sends 16 KB without saying what it is, or ends before it does", async () => {
    const much = say(connect(`localhost:${port}`));
    await until(() => much.text().includes("200"));
    much.socket.write("x".repeat(17 * 1024));
    await until(much.closed);
    expect(much.closed()).toBe(true);

    const gone = say(connect(`localhost:${port}`, login(), "GET / HT"));
    await until(() => gone.text().includes("200"));
    gone.socket.destroy();
    await new Promise((r) => setTimeout(r, 50));
    expect(connections).toBe(0);
  });
});

describe("behind a proxy that this machine uses", () => {
  it("gets what the site sends together with the proxy's answer", async () => {
    greeting = "220 ready\r\n";
    const upstream = net.createServer((socket) => {
      open.add(socket);
      socket.on("error", () => undefined);
      socket.once("data", () => {
        const remote = net.connect(port, "127.0.0.1");
        open.add(remote);
        remote.on("error", () => undefined);
        // One packet: the proxy's 200 and the site's first bytes.
        remote.once("data", (first) => {
          socket.write(Buffer.concat([Buffer.from("HTTP/1.1 200 OK\r\n\r\n"), first]));
          remote.pipe(socket);
          socket.pipe(remote);
        });
      });
    });
    const proxyUrl = new URL(`http://127.0.0.1:${await listen(upstream)}`);
    await guard.close();
    guard = await startGuardProxy({ policy: policy({ upstream: { https: proxyUrl, http: proxyUrl, noProxy: [] } }) });
    const c = say(connect(`site.test:${port}`));
    await until(() => c.text().includes("ready"));
    expect(c.text()).toBe("HTTP/1.1 200 Connection Established\r\n\r\n220 ready\r\n");
    c.socket.destroy();
    await new Promise<void>((resolve) => {
      upstream.close(() => resolve());
      for (const socket of open) socket.destroy();
    });
  });

  it("says what went wrong with the proxy itself, not with the site", () => {
    const failing = (code: string): string => byNameFailure(Object.assign(new Error(code), { code }), false);
    expect(failing("ENOTFOUND")).toBe("could not be found: its host name does not resolve");
    expect(failing("EAI_AGAIN")).toBe("could not be found: its host name does not resolve");
    expect(failing("ETIMEDOUT")).toBe("did not answer");
    expect(failing("EPIPE")).toBe("closed the connection");
    expect(byNameFailure(new Error("socket hang up"), false)).toBe("failed: socket hang up");
  });

  it("does not take a connection that never was for one that was made", () => {
    let made = 0;
    const socket = (over: object): never => ({ connecting: false, destroyed: false, once: () => undefined, ...over }) as never;
    whenConnected(socket({ destroyed: true }), () => made++);
    whenConnected(socket({ connecting: true }), () => made++);
    expect(made).toBe(0);
    whenConnected(socket({}), () => made++);
    expect(made).toBe(1);
  });
});

describe("the page's own name for this machine over IPv6", () => {
  it("is opened at that address", async (test) => {
    const six = http.createServer((_req, res) => res.end("six"));
    const at = await new Promise<number>((resolve) => {
      six.once("error", () => resolve(0));
      six.listen(0, "::1", () => resolve((six.address() as net.AddressInfo).port));
    });
    // A machine without IPv6 has no [::1] to open.
    if (at === 0) return test.skip();
    guard.beginChain(`http://[::1]:${at}/`);
    const c = say(
      `GET http://[::1]:${at}/ HTTP/1.1\r\nHost: [::1]:${at}\r\nSec-Fetch-Site: none\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\nConnection: close\r\n${login()}\r\n`,
    );
    await until(() => c.text().endsWith("six"));
    expect(c.text()).toMatch(/^HTTP\/1\.1 200 OK/);
    c.socket.destroy();
    six.closeAllConnections();
    await new Promise<void>((resolve) => six.close(() => resolve()));
  });
});
