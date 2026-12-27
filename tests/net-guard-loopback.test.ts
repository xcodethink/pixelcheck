/**
 * Loopback in the network guard: which spellings of this machine a tool may
 * open, PIXELCHECK_BLOCK_LOOPBACK, and the proxy's chain rules over real
 * sockets (Fetch Metadata for plain requests, the first bytes of a tunnel,
 * and the origins an explicit navigation remembers).
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests, judgeHost } from "../src/core/net-guard/judge.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { beginChainFor, blockedNotice, registerGuard } from "../src/core/net-guard/scope.js";
import { isExplicitLoopback } from "../src/core/net-guard/host-class.js";
import { assertSafeUrl, assertSafeUrlResolved, UnsafeUrlError } from "../src/core/url-guard.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "loop.test") return ["127.0.0.1"];
    if (host === "public.test") return ["93.184.216.34"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(() => {
  _setResolverForTests(null);
  vi.unstubAllEnvs();
});

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(UnsafeUrlError);
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

describe("which spellings of this machine open", () => {
  it("opens localhost, 127.0.0.0/8 and [::1] without a setting", () => {
    for (const url of ["http://localhost:3000/", "http://127.0.0.1:8000/a", "http://127.1.2.3/", "http://[::1]:5173/", "https://LOCALHOST/"]) {
      expect(() => assertSafeUrl(url), url).not.toThrow();
    }
  });

  it("refuses other spellings and names the three that work", () => {
    for (const url of ["http://localhost.:3000/", "http://app.localhost/", "http://[::ffff:127.0.0.1]/"]) {
      expect(refusal(() => assertSafeUrl(url)), url).toMatch(/use localhost, 127\.0\.0\.1 or \[::1\] with the same port/);
    }
    for (const url of ["http://0.0.0.0:3000/", "http://[::]:3000/"]) {
      expect(refusal(() => assertSafeUrl(url)), url).toMatch(/use 127\.0\.0\.1 with the same port/);
    }
  });

  it("gives no setting hint for those spellings, since the fix is the address", () => {
    expect(refusal(() => assertSafeUrl("http://app.localhost/"))).not.toMatch(/PIXELCHECK_ALLOW_PRIVATE/);
    expect(refusal(() => assertSafeUrl("http://0.0.0.0/"))).not.toMatch(/PIXELCHECK_ALLOW_PRIVATE/);
  });

  it("lets PIXELCHECK_ALLOW_PRIVATE open the other spellings", () => {
    expect(() => assertSafeUrl("http://app.localhost/", { allowPrivate: true })).not.toThrow();
  });

  it("refuses every spelling with PIXELCHECK_BLOCK_LOOPBACK=1, whatever else is set", () => {
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    for (const url of ["http://localhost:3000/", "http://127.0.0.1/", "http://[::1]/", "http://app.localhost/"]) {
      const msg = refusal(() => assertSafeUrl(url, { allowPrivate: true }));
      expect(msg, url).toMatch(/PIXELCHECK_BLOCK_LOOPBACK=1/);
    }
  });

  it("refuses 0.0.0.0/8 and [::] with PIXELCHECK_BLOCK_LOOPBACK=1, since they reach this machine too", () => {
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    for (const url of ["http://0.0.0.0:3000/", "http://0.1.2.3/", "http://[::]:3000/"]) {
      const msg = refusal(() => assertSafeUrl(url, { allowPrivate: true }));
      expect(msg, url).toMatch(/PIXELCHECK_BLOCK_LOOPBACK=1/);
    }
  });

  it("still blocks other private networks and metadata by default", () => {
    expect(refusal(() => assertSafeUrl("http://10.0.0.1/"))).toMatch(/PIXELCHECK_ALLOW_PRIVATE=1/);
    expect(refusal(() => assertSafeUrl("http://169.254.169.254/"))).toMatch(/cloud metadata/);
  });

  it("tells a file:// caller to serve the folder on 127.0.0.1, with no setting to add", () => {
    const msg = refusal(() => assertSafeUrl("file:///tmp/site/index.html"));
    expect(msg).toContain("python3 -m http.server 8000 --bind 127.0.0.1");
    expect(msg).toContain("http://127.0.0.1:8000/index.html");
    expect(msg).not.toMatch(/PIXELCHECK_ALLOW_PRIVATE/);
  });

  it("knows the explicit spellings", () => {
    expect(["localhost", "127.0.0.1", "127.255.0.9", "[::1]", "LocalHost"].map(isExplicitLoopback)).toEqual([true, true, true, true, true]);
    expect(["localhost.", "a.localhost", "[::ffff:127.0.0.1]", "0.0.0.0", "[::]", "10.0.0.1"].map(isExplicitLoopback)).toEqual([
      false, false, false, false, false, false,
    ]);
  });
});

describe("assertSafeUrlResolved and loopback", () => {
  it("opens an explicit loopback URL without looking it up", async () => {
    const lookups: string[] = [];
    _setResolverForTests(async (h) => {
      lookups.push(h);
      return ["127.0.0.1"];
    });
    await expect(assertSafeUrlResolved("http://localhost:3000/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("http://127.0.0.1:3000/")).resolves.toBeUndefined();
    expect(lookups).toEqual([]);
  });

  it("refuses a name that resolves to loopback, so DNS cannot stand in for localhost", async () => {
    const err = await assertSafeUrlResolved("http://loop.test:3000/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as Error).message.split("\n")[0]).toContain("resolves to 127.0.0.1");
    expect((err as Error).message).toContain("PIXELCHECK_ALLOW_HOSTS=loop.test:3000");
  });

  it("drops the setting hint when PIXELCHECK_BLOCK_LOOPBACK=1 refuses it", async () => {
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    const err = await assertSafeUrlResolved("http://localhost:3000/").catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/PIXELCHECK_BLOCK_LOOPBACK=1/);
    expect((err as Error).message).not.toMatch(/PIXELCHECK_ALLOW_HOSTS=/);
  });

  it("refuses every address of this machine with PIXELCHECK_BLOCK_LOOPBACK=1, whatever else allows it", async () => {
    _setResolverForTests(async (h) => (h === "zero.test" ? ["0.0.0.0"] : ["127.0.0.1"]));
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "1");
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "zero.test:3000,loop.test:3000,0.0.0.0:3000,[::]:3000");
    for (const url of ["http://zero.test:3000/", "http://loop.test:3000/", "http://0.0.0.0:3000/", "http://[::]:3000/"]) {
      const err = await assertSafeUrlResolved(url).catch((e: unknown) => e);
      expect(err, url).toBeInstanceOf(UnsafeUrlError);
      expect((err as Error).message, url).toMatch(/PIXELCHECK_BLOCK_LOOPBACK=1/);
      expect((err as Error).message, url).not.toMatch(/PIXELCHECK_ALLOW_HOSTS=/);
    }
  });

  it("judges 0.0.0.0/8 and [::] as this machine when blockLoopback is set", async () => {
    _setResolverForTests(async () => ["0.0.0.0"]);
    const p = policy({ allowPrivate: true, blockLoopback: true });
    for (const host of ["0.0.0.0", "0.1.2.3", "[::]", "zero.test"]) {
      expect((await judgeHost(p, host, 80)).allow, host).toBe(false);
    }
    expect(await judgeHost(policy({ allowPrivate: true }), "0.0.0.0", 80)).toEqual({ allow: false, cls: "unspecified", address: "0.0.0.0" });
  });
});

// ── the proxy's chain rules ────────────────────────────────────────────

type FetchMeta = { site?: string; mode?: string; dest?: string; origin?: string; referer?: string };

/** An HTTP server on 127.0.0.1 that records each request's path. */
async function httpTarget(): Promise<{ port: number; paths: string[]; close: () => Promise<void> }> {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(String(req.url));
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: (server.address() as net.AddressInfo).port, paths, close: () => new Promise((r) => server.close(() => r())) };
}

/** A TCP server on 127.0.0.1 that records the first bytes of each connection. */
async function rawTarget(): Promise<{ port: number; received: Buffer[]; close: () => Promise<void> }> {
  const received: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((s) => {
    sockets.add(s);
    s.once("data", (d) => received.push(d));
    s.on("error", () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

function auth(g: GuardProxy): string {
  return `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
}

function request(g: GuardProxy, url: string, meta: FetchMeta): Promise<{ status: number; blocked?: string }> {
  const proxy = new URL(g.proxy.server);
  const headers: Record<string, string> = { host: new URL(url).host, "proxy-authorization": auth(g) };
  if (meta.site) headers["sec-fetch-site"] = meta.site;
  if (meta.mode) headers["sec-fetch-mode"] = meta.mode;
  if (meta.dest) headers["sec-fetch-dest"] = meta.dest;
  if (meta.origin) headers.origin = meta.origin;
  if (meta.referer) headers.referer = meta.referer;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: Number(proxy.port), path: url, headers, agent: false }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode ?? 0, blocked: res.headers["x-pixelcheck-blocked"] as string | undefined }));
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * Open a tunnel to `hostPort`, send `first`, and report whether the far end
 * received it (the tunnel was let through) or the proxy closed it.
 */
async function tunnel(g: GuardProxy, hostPort: string, first: Buffer, t: Awaited<ReturnType<typeof rawTarget>>): Promise<"through" | "closed"> {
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
  const before = t.received.length;
  const outcome = await new Promise<"through" | "closed">((resolve) => {
    const poll = setInterval(() => {
      if (t.received.length > before) finish("through");
    }, 10);
    const finish = (v: "through" | "closed"): void => {
      clearInterval(poll);
      resolve(v);
    };
    socket.on("close", () => setTimeout(() => finish(t.received.length > before ? "through" : "closed"), 50));
    socket.on("error", () => undefined);
    socket.write(first);
  });
  socket.destroy();
  return outcome;
}

const NAVIGATE = { mode: "navigate", dest: "document" };
const TLS_HELLO = Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00]);
const wsHead = (port: number, origin: string): Buffer =>
  Buffer.from(
    `GET /socket HTTP/1.1\r\nHost: localhost:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: ${origin}\r\n\r\n`,
  );

describe("chain rules: plain requests to this machine", () => {
  let t: Awaited<ReturnType<typeof httpTarget>>;
  let g: GuardProxy | undefined;
  beforeEach(async () => {
    t = await httpTarget();
  });
  afterEach(async () => {
    await g?.close();
    g = undefined;
    await t.close();
  });

  it("lets the page's own requests through: same-origin and same-site", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain(`http://127.0.0.1:${t.port + 1}/`);
    expect((await request(g, `http://127.0.0.1:${t.port}/own`, { site: "same-origin", mode: "cors", dest: "empty" })).status).toBe(200);
    expect((await request(g, `http://localhost:${t.port}/sibling`, { site: "same-site", mode: "no-cors", dest: "image" })).status).toBe(200);
    expect(t.paths).toEqual(["/own", "/sibling"]);
    expect(g.blocked).toEqual([]);
  });

  it("refuses a subresource from another site, and records it", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain(`http://localhost:${t.port}/`);
    const res = await request(g, `http://127.0.0.1:${t.port}/admin`, { site: "cross-site", mode: "no-cors", dest: "image" });
    expect(res).toEqual({ status: 403, blocked: "loopback" });
    expect(t.paths).toEqual([]);
    expect(g.blocked).toEqual([{ target: `http://127.0.0.1:${t.port}/admin`, cls: "loopback", address: "127.0.0.1" }]);
  });

  it("lets a local page under another spelling through by its Origin, which a page elsewhere cannot claim", async () => {
    g = await startGuardProxy({ policy: policy() });
    const api = (origin: string): Promise<{ status: number }> =>
      request(g!, `http://127.0.0.1:${t.port}/api`, { site: "cross-site", mode: "cors", dest: "empty", origin });
    expect((await api("http://localhost:3000")).status).toBe(200);
    expect((await api("https://public.test")).status).toBe(403);
    expect((await api("null")).status).toBe(403);
    expect(t.paths).toEqual(["/api"]);
  });

  it("refuses a request without Fetch Metadata", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain(`http://localhost:${t.port}/`);
    expect((await request(g, `http://127.0.0.1:${t.port}/bare`, {})).status).toBe(403);
    expect(t.paths).toEqual([]);
  });

  it("lets a page here wait for an answer, for which WebKit sends no Fetch Metadata: by its Origin, or its Referer to its own site", async () => {
    g = await startGuardProxy({ policy: policy() });
    const here = `http://127.0.0.1:${t.port}`;
    const ask = async (path: string, from: { origin?: string; referer?: string }, base = here): Promise<number> =>
      (await request(g!, `${base}${path}`, from)).status;
    expect(await ask("/get", { referer: `${here}/page?a=b` })).toBe(200);
    expect(await ask("/post", { origin: here, referer: `${here}/` })).toBe(200);
    expect(await ask("/api", { origin: "http://localhost:3000", referer: "http://localhost:3000/" })).toBe(200);
    // Not from a page elsewhere, nor where one sent the request on.
    expect(await ask("/no", { referer: "https://public.test/" })).toBe(403);
    expect(await ask("/no", { origin: "https://public.test", referer: `${here}/` })).toBe(403);
    expect(await ask("/no", { origin: "null", referer: `${here}/` })).toBe(403);
    // Without an Origin it can only be meant for the page's own site.
    expect(await ask("/no", { referer: "http://127.0.0.1:3000/" })).toBe(403);
    expect(await ask("/no", { referer: `${here}/` }, `http://localhost:${t.port}`)).toBe(403);
    expect(await ask("/no", { referer: "about:blank" })).toBe(403);
    expect(t.paths).toEqual(["/get", "/post", "/api"]);
  });

  it("does not take the page the browser shows for a refused address for a page here", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain("https://public.test/");
    const here = `http://127.0.0.1:${t.port}`;
    expect((await request(g, `${here}/admin`, { site: "cross-site", ...NAVIGATE })).status).toBe(403);
    expect((await request(g, `${here}/more`, { origin: here, referer: `${here}/admin` })).status).toBe(403);
    expect((await request(g, `${here}/more`, { referer: `${here}/admin` })).status).toBe(403);
    expect(t.paths).toEqual([]);
  });

  it("lets a top-level navigation through only to an origin the chain remembers", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain(`http://localhost:${t.port}/start`);
    // The tool's own navigation, and a sign-in callback coming back from another site.
    expect((await request(g, `http://localhost:${t.port}/start`, { site: "none", ...NAVIGATE })).status).toBe(200);
    expect((await request(g, `http://localhost:${t.port}/callback`, { site: "cross-site", ...NAVIGATE })).status).toBe(200);
    // localhost, 127.0.0.1 and [::1] are one host for the chain.
    expect((await request(g, `http://127.0.0.1:${t.port}/same-port`, { site: "none", ...NAVIGATE })).status).toBe(200);
    // Another port, or a frame rather than the top-level page, is refused.
    expect((await request(g, `http://127.0.0.1:${t.port + 1}/other-port`, { site: "cross-site", ...NAVIGATE })).status).toBe(403);
    expect((await request(g, `http://127.0.0.1:${t.port}/frame`, { site: "cross-site", mode: "navigate", dest: "iframe" })).status).toBe(403);
    expect(t.paths).toEqual(["/start", "/callback", "/same-port"]);
  });

  it("refuses what the browser's page for a refused address asks of that address, such as its icon", async () => {
    // Firefox shows the refusal at the address that was refused, so that the
    // icon it then asks for is a request of the same origin.
    g = await startGuardProxy({ policy: policy() });
    g.beginChain("https://public.test/");
    const icon = (host: string): Promise<{ status: number }> =>
      request(g!, `http://${host}:${t.port}/favicon.ico`, { site: "same-origin", mode: "no-cors", dest: "image" });
    expect((await icon("127.0.0.1")).status).toBe(200);
    expect((await request(g, `http://127.0.0.1:${t.port}/admin`, { site: "cross-site", ...NAVIGATE })).status).toBe(403);
    expect((await icon("127.0.0.1")).status).toBe(403);
    // One host under three names, as for the chain.
    expect((await icon("localhost")).status).toBe(403);
    // Another port was not refused.
    const other = await httpTarget();
    expect((await request(g, `http://127.0.0.1:${other.port}/own`, { site: "same-origin", mode: "cors", dest: "empty" })).status).toBe(200);
    await other.close();
    expect(t.paths).toEqual(["/favicon.ico"]);
  });

  it("lets a page's own requests through again once the address has opened, or a new one is asked for", async () => {
    g = await startGuardProxy({ policy: policy() });
    const own = async (): Promise<number> =>
      (await request(g!, `http://localhost:${t.port}/own`, { site: "same-origin", mode: "cors", dest: "empty" })).status;
    const go = async (): Promise<number> => (await request(g!, `http://localhost:${t.port}/page`, { site: "none", ...NAVIGATE })).status;
    g.beginChain("https://public.test/");
    expect([await go(), await own()]).toEqual([403, 403]);
    g.beginChain(`http://localhost:${t.port}/page`);
    expect([await own(), await go(), await own()]).toEqual([200, 200, 200]);
  });

  it("remembers only the scheme and port of the latest explicit navigation", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain(`https://localhost:${t.port}/`);
    expect((await request(g, `http://localhost:${t.port}/plain`, { site: "none", ...NAVIGATE })).status).toBe(403);
    g.beginChain(`http://localhost:${t.port}/`);
    expect((await request(g, `http://localhost:${t.port}/now`, { site: "none", ...NAVIGATE })).status).toBe(200);
    g.beginChain("https://public.test/");
    expect((await request(g, `http://localhost:${t.port}/after`, { site: "cross-site", ...NAVIGATE })).status).toBe(403);
    g.beginChain("not a url");
    expect((await request(g, `http://localhost:${t.port}/junk`, { site: "none", ...NAVIGATE })).status).toBe(403);
    expect(t.paths).toEqual(["/now"]);
  });

  it("never applies to other spellings or to names that resolve to loopback", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain(`http://localhost:${t.port}/`);
    expect((await request(g, `http://loop.test:${t.port}/rebind`, { site: "same-origin", mode: "cors", dest: "empty" })).status).toBe(403);
    expect((await request(g, `http://app.localhost:${t.port}/sub`, { site: "same-site", mode: "cors", dest: "empty" })).status).toBe(403);
    expect(t.paths).toEqual([]);
  });

  it("refuses everything with PIXELCHECK_BLOCK_LOOPBACK, and PIXELCHECK_ALLOW_PRIVATE does not lift the chain rules", async () => {
    g = await startGuardProxy({ policy: policy({ allowPrivate: true, blockLoopback: true }) });
    g.beginChain(`http://localhost:${t.port}/`);
    expect((await request(g, `http://localhost:${t.port}/own`, { site: "same-origin", mode: "cors", dest: "empty" })).status).toBe(403);
    await g.close();
    g = await startGuardProxy({ policy: policy({ allowPrivate: true }) });
    expect((await request(g, `http://127.0.0.1:${t.port}/any`, { site: "cross-site", mode: "no-cors", dest: "image" })).status).toBe(403);
    expect(t.paths).toEqual([]);
  });

  it("refuses 0.0.0.0 with PIXELCHECK_BLOCK_LOOPBACK even when private hosts are allowed", async () => {
    g = await startGuardProxy({ policy: policy({ allowPrivate: true, blockLoopback: true }) });
    const r = await request(g, `http://0.0.0.0:${t.port}/zero`, { site: "same-origin", mode: "cors", dest: "empty" });
    expect(r.status).toBe(403);
    expect(t.paths).toEqual([]);
  });
});

describe("chain rules: tunnels to this machine", () => {
  let t: Awaited<ReturnType<typeof rawTarget>>;
  let g: GuardProxy | undefined;
  beforeEach(async () => {
    t = await rawTarget();
  });
  afterEach(async () => {
    await g?.close();
    g = undefined;
    await t.close();
  });

  it("lets TLS through only to an https origin the chain remembers", async () => {
    g = await startGuardProxy({ policy: policy() });
    g.beginChain(`https://localhost:${t.port}/`);
    expect(await tunnel(g, `127.0.0.1:${t.port}`, TLS_HELLO, t)).toBe("through");
    expect(t.received[0]?.[0]).toBe(0x16);
    g.beginChain(`http://localhost:${t.port}/`);
    expect(await tunnel(g, `127.0.0.1:${t.port}`, TLS_HELLO, t)).toBe("closed");
    expect(g.blocked).toEqual([{ target: `127.0.0.1:${t.port}`, cls: "loopback" }]);
  });

  it("decides a WebSocket by its Origin", async () => {
    g = await startGuardProxy({ policy: policy() });
    expect(await tunnel(g, `localhost:${t.port}`, wsHead(t.port, "http://localhost:3000"), t)).toBe("through");
    expect(t.received[0]?.toString("latin1")).toMatch(/^GET \/socket HTTP\/1\.1/);
    expect(await tunnel(g, `localhost:${t.port}`, wsHead(t.port, "https://public.test"), t)).toBe("closed");
    expect(await tunnel(g, `localhost:${t.port}`, wsHead(t.port, "null"), t)).toBe("closed");
    expect(t.received).toHaveLength(1);
  });

  it("decides a plain request in a tunnel by its Fetch Metadata", async () => {
    g = await startGuardProxy({ policy: policy() });
    const head = (site: string): Buffer =>
      Buffer.from(`GET /x HTTP/1.1\r\nHost: localhost:${t.port}\r\nSec-Fetch-Site: ${site}\r\nSec-Fetch-Mode: cors\r\nSec-Fetch-Dest: empty\r\n\r\n`);
    expect(await tunnel(g, `localhost:${t.port}`, head("same-origin"), t)).toBe("through");
    expect(await tunnel(g, `localhost:${t.port}`, head("cross-site"), t)).toBe("closed");
  });

  it("refuses a tunnel with PIXELCHECK_BLOCK_LOOPBACK before it is opened", async () => {
    g = await startGuardProxy({ policy: policy({ blockLoopback: true }) });
    g.beginChain(`https://localhost:${t.port}/`);
    expect(await tunnel(g, `localhost:${t.port}`, TLS_HELLO, t)).toBe("closed");
    expect(t.received).toEqual([]);
  });
});

describe("beginChainFor", () => {
  it("starts a chain on the guard registered for the page's context", async () => {
    const t = await httpTarget();
    const g = await startGuardProxy({ policy: policy() });
    try {
      const context = {};
      registerGuard(context, g);
      beginChainFor({ context: () => context }, `http://localhost:${t.port}/`);
      expect((await request(g, `http://localhost:${t.port}/go`, { site: "none", ...NAVIGATE })).status).toBe(200);
      beginChainFor({ context: () => context }, "https://public.test/");
      expect((await request(g, `http://localhost:${t.port}/again`, { site: "none", ...NAVIGATE })).status).toBe(403);
    } finally {
      await g.close();
      await t.close();
    }
  });

  it("does nothing for a page without a context or a context without a guard", () => {
    expect(() => beginChainFor({}, "http://localhost/")).not.toThrow();
    expect(() => beginChainFor({ context: () => ({}) }, "http://localhost/")).not.toThrow();
    registerGuard({}, undefined);
  });
});

describe("the reply's notice under PIXELCHECK_BLOCK_LOOPBACK", () => {
  it("names the setting that refused this machine instead of suggesting settings that cannot lift it", () => {
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    const text = blockedNotice([
      { target: "http://localhost:3000/a.png", cls: "loopback" },
      { target: "http://0.0.0.0:3000/", cls: "unspecified" },
    ])!;
    expect(text).toContain("- http://localhost:3000 (");
    expect(text).toContain("PIXELCHECK_BLOCK_LOOPBACK=1");
    expect(text).not.toMatch(/PIXELCHECK_ALLOW_PRIVATE|PIXELCHECK_ALLOW_HOSTS/);
  });

  it("still suggests the allow settings for a private address refused in the same call", () => {
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    const text = blockedNotice([
      { target: "http://localhost:3000/a.png", cls: "loopback" },
      { target: "http://10.0.0.5/", cls: "private" },
    ])!;
    expect(text).toContain("PIXELCHECK_BLOCK_LOOPBACK=1");
    expect(text).toMatch(/PIXELCHECK_ALLOW_PRIVATE=1/);
  });

  it("suggests naming the port, not PIXELCHECK_ALLOW_PRIVATE, for this machine when PIXELCHECK_BLOCK_LOOPBACK is not set", () => {
    const text = blockedNotice([{ target: "http://localhost:3000/a.png", cls: "loopback" }])!;
    expect(text).toContain("add that port to PIXELCHECK_ALLOW_HOSTS");
    expect(text).not.toMatch(/PIXELCHECK_ALLOW_PRIVATE/);
    expect(text).not.toContain("PIXELCHECK_BLOCK_LOOPBACK");
  });
});
