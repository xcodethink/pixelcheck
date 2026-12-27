/**
 * PIXELCHECK_ALLOW_HOSTS entries for this machine, link-local addresses and
 * the cloud metadata list.
 *
 * - An entry naming this machine under another spelling (`app.localhost`,
 *   `[::ffff:127.0.0.1]`, `0.0.0.0`, a name such as `lvh.me` that resolves
 *   to 127.0.0.1) used to open that port to every page from every site,
 *   past the rules that keep pages from elsewhere off this machine. Now a
 *   `*.localhost` entry with its port opens the name behind those rules;
 *   a name such as `lvh.me` opens only in a tunnel (https by the entry, a
 *   WebSocket by its Origin), since over plain http the browser sends it no
 *   Fetch Metadata to tell its own requests from another site's; other
 *   spellings are ignored and named.
 * - An entry for this machine without a port let a navigation, or any TLS
 *   connection, into every local port. It is now ignored and named.
 * - PIXELCHECK_ALLOW_PRIVATE no longer opens link-local addresses
 *   (169.254.0.0/16, fe80::/10), where clouds run internal services; an
 *   entry naming the address itself does.
 * - Azure's WireServer, Oracle's older and IPv6 metadata addresses and
 *   Tencent Cloud's metadata addresses join the metadata list.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests, judgeHost } from "../src/core/net-guard/judge.js";
import { ignoredHostsNote, parseAllowHosts, type NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { blockedNotice } from "../src/core/net-guard/scope.js";
import { classifyHost } from "../src/core/net-guard/host-class.js";
import { assertSafeUrl, assertSafeUrlResolved, UnsafeUrlError } from "../src/core/url-guard.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "lvh.test") return ["127.0.0.1"];
    if (host === "zero.test") return ["0.0.0.0"];
    if (host === "linklocal.test") return ["169.254.1.1"];
    if (host === "public.test") return ["93.184.216.34"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(() => {
  _setResolverForTests(null);
  vi.unstubAllEnvs();
});

const rules = (value: string): NetGuardPolicy["allowHosts"] => parseAllowHosts(value).rules;

// ── the metadata list ───────────────────────────────────────────────

describe("metadata endpoints", () => {
  const ADDED = ["168.63.129.16", "192.0.0.192", "169.254.0.23", "169.254.10.10", "[fd00:c1::a9fe:a9fe]", "[fd00:c1:0:0:0:0:a9fe:a9fe]"];

  it.each(ADDED)("%s is a metadata endpoint", (host) => {
    expect(classifyHost(host)).toBe("metadata");
  });

  it.each(ADDED)("%s is refused whatever is allowed", async (host) => {
    expect(() => assertSafeUrl(`http://${host}/`, { allowPrivate: true, allowLinkLocal: true })).toThrow(UnsafeUrlError);
    const p = policy({ allowPrivate: true, allowHosts: [{ host }] });
    expect((await judgeHost(p, host, 80)).allow).toBe(false);
  });
});

// ── link-local ──────────────────────────────────────────────────────

describe("link-local addresses", () => {
  it("are not opened by PIXELCHECK_ALLOW_PRIVATE", async () => {
    expect(() => assertSafeUrl("http://169.254.1.1/", { allowPrivate: true })).toThrow(/link-local/);
    expect((await judgeHost(policy({ allowPrivate: true }), "169.254.1.1", 80)).allow).toBe(false);
    expect((await judgeHost(policy({ allowPrivate: true }), "linklocal.test", 80)).allow).toBe(false);
  });

  it("open where an entry names the address itself", async () => {
    const p = policy({ allowHosts: rules("169.254.1.1") });
    expect((await judgeHost(p, "169.254.1.1", 80)).allow).toBe(true);
    expect((await judgeHost(p, "linklocal.test", 80)).allow).toBe(true);
  });

  it("do not open for an entry that names only a host resolving there", async () => {
    const p = policy({ allowPrivate: true, allowHosts: rules("linklocal.test") });
    expect(await judgeHost(p, "linklocal.test", 80)).toEqual({ allow: false, cls: "link-local", address: "169.254.1.1" });
  });

  it("say which entry opens them, and that PIXELCHECK_ALLOW_PRIVATE does not", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "1");
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "");
    const err = (await assertSafeUrlResolved("http://linklocal.test/").catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect(err.message).toContain("PIXELCHECK_ALLOW_HOSTS=169.254.1.1");
    expect(err.message).toContain("PIXELCHECK_ALLOW_PRIVATE does not open link-local addresses");
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "169.254.1.1");
    await expect(assertSafeUrlResolved("http://linklocal.test/")).resolves.toBeUndefined();
  });
});

// ── entries for this machine ────────────────────────────────────────

describe("entries for this machine", () => {
  it("are ignored, and named, without a port or for 0.0.0.0 and [::]", () => {
    const { rules: kept, invalid } = parseAllowHosts(
      "localhost, 127.0.0.1, [::1], app.localhost, 0.0.0.0:3000, [::]:3000, [::ffff:127.0.0.1]:3000, localhost:8080, app.localhost:3000, staging.test",
    );
    expect(kept).toEqual([{ host: "localhost", port: 8080 }, { host: "app.localhost", port: 3000 }, { host: "staging.test" }]);
    expect(invalid).toEqual(["localhost", "127.0.0.1", "[::1]", "app.localhost", "0.0.0.0:3000", "[::]:3000", "[::ffff:127.0.0.1]:3000"]);
    const note = ignoredHostsNote([...invalid, "bad/entry"])!;
    expect(note).toContain('ignored: "bad/entry".');
    expect(note).toContain('for this machine that were ignored: "localhost", "127.0.0.1", "[::1]", "app.localhost", "0.0.0.0:3000" and 2 more.');
    expect(note).toContain("such as localhost:8080");
  });

  it("do not let the judge open this machine under another spelling", async () => {
    const p = policy({ allowHosts: rules("app.localhost:3000, lvh.test:3000, [::ffff:127.0.0.1]:3000") });
    expect(await judgeHost(p, "app.localhost", 3000)).toEqual({ allow: false, cls: "loopback", address: "localhost" });
    expect(await judgeHost(p, "lvh.test", 3000)).toEqual({ allow: false, cls: "loopback", address: "127.0.0.1" });
    expect((await judgeHost(p, "[::ffff:127.0.0.1]", 3000)).allow).toBe(false);
    expect((await judgeHost(p, "zero.test", 3000)).allow).toBe(false);
  });

  it("let the tool open a *.localhost name on that port, and no other", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "app.localhost:3000");
    await expect(assertSafeUrlResolved("http://app.localhost:3000/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("http://app.localhost:3001/")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("let the tool open another name for this machine over https only, and say what works over http", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "lvh.test:3000");
    await expect(assertSafeUrlResolved("https://lvh.test:3000/")).resolves.toBeUndefined();
    const plain = (await assertSafeUrlResolved("http://lvh.test:3000/").catch((e: unknown) => e)) as Error;
    expect(plain).toBeInstanceOf(UnsafeUrlError);
    expect(plain.message).toContain("over plain http the guard cannot tell this page's requests from another site's");
    expect(plain.message).toContain("Open it as http://localhost:3000/ or http://lvh.localhost:3000/");
    const other = (await assertSafeUrlResolved("http://lvh.test:3001/").catch((e: unknown) => e)) as Error;
    expect(other).toBeInstanceOf(UnsafeUrlError);
    expect(other.message).toContain("Open it as http://localhost:3001/ or http://lvh.localhost:3001/ instead");
    expect(other.message).toContain("PIXELCHECK_ALLOW_HOSTS=lvh.test:3001");
    expect(other.message).not.toContain("PIXELCHECK_ALLOW_PRIVATE");
    const tls = (await assertSafeUrlResolved("https://lvh.test:3001/").catch((e: unknown) => e)) as Error;
    expect(tls.message).toContain("To open it by this name, set PIXELCHECK_ALLOW_HOSTS=lvh.test:3001");
  });

  it("do not open 0.0.0.0 for the tool", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "0.0.0.0:3000");
    const err = (await assertSafeUrlResolved("http://0.0.0.0:3000/").catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect(err.message).toContain("use 127.0.0.1 with the same port");
    expect(err.message).toContain('"0.0.0.0:3000"');
  });
});

// ── through the proxy ───────────────────────────────────────────────

type FetchMeta = { site?: string; mode?: string; dest?: string; origin?: string };
const FROM_ELSEWHERE: FetchMeta = { site: "cross-site", mode: "cors", dest: "empty", origin: "https://public.test" };
const NAVIGATION_FROM_ELSEWHERE: FetchMeta = { site: "cross-site", mode: "navigate", dest: "document" };
const OWN: FetchMeta = { site: "same-origin", mode: "cors", dest: "empty" };
const TLS_HELLO = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00]);

function auth(g: GuardProxy): string {
  return `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
}

function request(g: GuardProxy, url: string, meta: FetchMeta): Promise<number> {
  const proxy = new URL(g.proxy.server);
  const headers: Record<string, string> = { host: new URL(url).host, "proxy-authorization": auth(g) };
  if (meta.site) headers["sec-fetch-site"] = meta.site;
  if (meta.mode) headers["sec-fetch-mode"] = meta.mode;
  if (meta.dest) headers["sec-fetch-dest"] = meta.dest;
  if (meta.origin) headers.origin = meta.origin;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: Number(proxy.port), path: url, headers, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Open a tunnel, send `first`, and say whether the far end got it. */
async function tunnel(g: GuardProxy, hostPort: string, first: Buffer, received: Buffer[]): Promise<"through" | "closed"> {
  const proxy = new URL(g.proxy.server);
  const { status, socket } = await new Promise<{ status: number; socket: net.Socket }>((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: Number(proxy.port), method: "CONNECT", path: hostPort, headers: { "proxy-authorization": auth(g) }, agent: false });
    req.on("connect", (res, s) => resolve({ status: res.statusCode ?? 0, socket: s }));
    req.on("error", reject);
    req.end();
  });
  if (status !== 200) {
    socket.destroy();
    return "closed";
  }
  const before = received.length;
  const outcome = await new Promise<"through" | "closed">((resolve) => {
    const poll = setInterval(() => {
      if (received.length > before) finish("through");
    }, 10);
    const finish = (v: "through" | "closed"): void => {
      clearInterval(poll);
      resolve(v);
    };
    socket.on("close", () => setTimeout(() => finish(received.length > before ? "through" : "closed"), 50));
    socket.on("error", () => undefined);
    socket.write(first);
  });
  socket.destroy();
  return outcome;
}

describe("a name for this machine through the proxy", () => {
  let server: http.Server;
  let raw: net.Server;
  let port = 0;
  let rawPort = 0;
  const paths: string[] = [];
  const received: Buffer[] = [];
  let g: GuardProxy | undefined;

  beforeEach(async () => {
    paths.length = 0;
    received.length = 0;
    server = http.createServer((req, res) => {
      paths.push(String(req.url));
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as net.AddressInfo).port;
    raw = net.createServer((s) => {
      s.on("data", (d: Buffer) => received.push(d));
      s.on("error", () => s.destroy());
    });
    await new Promise<void>((r) => raw.listen(0, "127.0.0.1", () => r()));
    rawPort = (raw.address() as net.AddressInfo).port;
  });
  afterEach(async () => {
    await g?.close();
    g = undefined;
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await new Promise<void>((r) => raw.close(() => r()));
  });

  it("does not let a page from elsewhere read a port named by a name that resolves to 127.0.0.1", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`lvh.test:${port}`) }) });
    expect(await request(g, `http://lvh.test:${port}/admin`, FROM_ELSEWHERE)).toBe(403);
    expect(paths).toEqual([]);
    expect(g.blocked).toEqual([{ target: `http://lvh.test:${port}/admin`, cls: "loopback", address: "127.0.0.1" }]);
  });

  it("does not trust Fetch Metadata over plain http at such a name, which the browser never sends there", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`lvh.test:${port}`) }) });
    expect(await request(g, `http://lvh.test:${port}/own`, OWN)).toBe(403);
    expect(await request(g, `http://lvh.test:${port}/callback`, NAVIGATION_FROM_ELSEWHERE)).toBe(403);
    expect(paths).toEqual([]);
  });

  it("lets TLS to such a name in by its entry, to the address it judged", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`lvh.test:${rawPort}`) }) });
    expect(await tunnel(g, `lvh.test:${rawPort}`, TLS_HELLO, received)).toBe("through");
    expect(await tunnel(g, `lvh.test:${rawPort + 1}`, TLS_HELLO, received)).toBe("closed");
  });

  it("keeps the rules for this machine for a *.localhost name: its own requests and a navigation in, not another site's", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`app.localhost:${port}`) }) });
    expect(await request(g, `http://app.localhost:${port}/admin`, FROM_ELSEWHERE)).toBe(403);
    expect(await request(g, `http://app.localhost:${port}/own`, OWN)).toBe(200);
    expect(await request(g, `http://app.localhost:${port}/callback`, NAVIGATION_FROM_ELSEWHERE)).toBe(200);
    expect(
      await request(g, `http://app.localhost:${port}/api`, { site: "cross-site", mode: "cors", dest: "empty", origin: `http://app.localhost:${port + 1}` }),
    ).toBe(200);
    expect(paths).toEqual(["/own", "/callback", "/api"]);
  });

  it("lets the *.localhost page the tool opened call this machine's other addresses, as a localhost page can", async () => {
    // Chromium counts app.localhost cross-site to localhost and 127.0.0.1.
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`app.localhost:${port + 1}`) }) });
    const fromApp: FetchMeta = { site: "cross-site", mode: "cors", dest: "empty", origin: `http://app.localhost:${port + 1}` };
    expect(await request(g, `http://localhost:${port}/api`, fromApp)).toBe(200);
    expect(await request(g, `http://127.0.0.1:${port}/api2`, fromApp)).toBe(200);
    expect(await request(g, `http://127.0.0.1:${port}/admin`, FROM_ELSEWHERE)).toBe(403);
    const ws = (origin: string): Buffer =>
      Buffer.from(
        `GET /socket HTTP/1.1\r\nHost: localhost:${rawPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: ${origin}\r\n\r\n`,
      );
    expect(await tunnel(g, `localhost:${rawPort}`, ws(`http://app.localhost:${port + 1}`), received)).toBe("through");
    expect(await tunnel(g, `localhost:${rawPort}`, ws("https://public.test"), received)).toBe("closed");
    expect(paths).toEqual(["/api", "/api2"]);
  });

  it("does not let an entry for one name open another name on that port", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`lvh.test:${port}`) }) });
    expect(await request(g, `http://app.localhost:${port}/callback`, NAVIGATION_FROM_ELSEWHERE)).toBe(403);
    expect(paths).toEqual([]);
  });

  it("does not let a navigation into an unnamed port, or TLS into any port, through a port-less entry", async () => {
    // A port-less entry for this machine is ignored when read from the environment; one built directly opens nothing either.
    g = await startGuardProxy({ policy: policy({ allowHosts: [{ host: "localhost" }] }) });
    g.beginChain(`http://localhost:${port + 1}/`);
    expect(await request(g, `http://localhost:${port}/callback`, NAVIGATION_FROM_ELSEWHERE)).toBe(403);
    expect(await tunnel(g, `localhost:${rawPort}`, TLS_HELLO, received)).toBe("closed");
    expect(paths).toEqual([]);
  });

  it("lets TLS into a local port an entry names with its port", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`localhost:${rawPort}`) }) });
    expect(await tunnel(g, `127.0.0.1:${rawPort}`, TLS_HELLO, received)).toBe("through");
  });

  it("lets a WebSocket from the same local name in, and refuses one from elsewhere", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: rules(`lvh.test:${rawPort}`) }) });
    const ws = (origin: string): Buffer =>
      Buffer.from(
        `GET /socket HTTP/1.1\r\nHost: lvh.test:${rawPort}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: ${origin}\r\n\r\n`,
      );
    expect(await tunnel(g, `lvh.test:${rawPort}`, ws("https://public.test"), received)).toBe("closed");
    expect(await tunnel(g, `lvh.test:${rawPort}`, ws(`http://lvh.test:${rawPort + 1}`), received)).toBe("through");
  });

  it("refuses 0.0.0.0 under PIXELCHECK_ALLOW_PRIVATE, and never asks an upstream proxy for it", async () => {
    const upstreamSaw: string[] = [];
    const upstream = http.createServer((req, res) => {
      upstreamSaw.push(`${req.method} ${req.url}`);
      res.writeHead(502).end();
    });
    upstream.on("connect", (req, socket: net.Socket) => {
      upstreamSaw.push(`CONNECT ${req.url}`);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    try {
      const up = new URL(`http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`);
      g = await startGuardProxy({ policy: policy({ allowPrivate: true, upstream: { http: up, https: up, noProxy: [] } }) });
      expect(await request(g, `http://0.0.0.0:${port}/z`, OWN)).toBe(403);
      expect(upstreamSaw).toEqual([]);
    } finally {
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});

// ── the notice ──────────────────────────────────────────────────────

describe("the notice for refused requests", () => {
  it("does not suggest PIXELCHECK_ALLOW_PRIVATE for this machine, and says how a sign-in callback gets back", () => {
    const text = blockedNotice([
      { target: "http://localhost:3000/a.png", cls: "loopback" },
      { target: "http://0.0.0.0:3000/", cls: "unspecified" },
    ])!;
    expect(text).not.toContain("PIXELCHECK_ALLOW_PRIVATE");
    expect(text).toContain("not pages from elsewhere");
    expect(text).toContain("add that port to PIXELCHECK_ALLOW_HOSTS, such as localhost:8080");
  });

  it("says a link-local address opens only by an entry naming it", () => {
    const text = blockedNotice([{ target: "http://169.254.1.1/", cls: "link-local" }])!;
    expect(text).toContain("A link-local address opens only when PIXELCHECK_ALLOW_HOSTS names the address itself");
    expect(text).not.toContain("To allow private hosts");
  });

  it("keeps the private-network advice for private addresses alongside", () => {
    const text = blockedNotice([
      { target: "http://localhost:3000/", cls: "loopback" },
      { target: "http://10.0.0.5/", cls: "private" },
    ])!;
    expect(text).toContain("To allow private hosts");
    expect(text).toContain("not pages from elsewhere");
  });

  it("names entries for this machine that were ignored", () => {
    const text = blockedNotice([{ target: "http://localhost:3000/", cls: "loopback" }], ["localhost"])!;
    expect(text).toContain('PIXELCHECK_ALLOW_HOSTS has an entry for this machine that was ignored: "localhost".');
  });
});
