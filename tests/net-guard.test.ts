/**
 * The network guard without a browser: the policy, the address check, the
 * proxy over real sockets, the resolving URL check and the reply's notice.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests, judgeHost } from "../src/core/net-guard/judge.js";
import {
  bypassesUpstream,
  hostAllowed,
  parseAllowHosts,
  upstreamFromEnv,
  type NetGuardPolicy,
} from "../src/core/net-guard/policy.js";
import { _setDialForTests, startGuardProxy, UNSUPPORTED_UPSTREAM, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { blockedNotice, currentNetGuard, startScopedGuardProxy } from "../src/core/net-guard/scope.js";
import { assertSafeUrlResolved, UnsafeUrlError } from "../src/core/url-guard.js";
import { makeCallToolHandler } from "../src/mcp/server.js";
import { textResult } from "../src/mcp/result.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

const DNS: Record<string, string[]> = {
  "public.test": ["93.184.216.34"],
  "inside.test": ["10.0.0.5"],
  "meta.test": ["169.254.169.254"],
  "mixed.test": ["10.0.0.5", "93.184.216.34"],
  "both-meta.test": ["93.184.216.34", "169.254.169.254"],
  // A public site, served by a local server through the dial seam.
  "site.test": ["203.0.113.10"],
};

beforeEach(() => {
  _setResolverForTests(async (host) => {
    const found = DNS[host];
    if (!found) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return found;
  });
});
afterEach(() => {
  _setResolverForTests(null);
  _setDialForTests(null);
  vi.unstubAllEnvs();
});

/** Send connections for the public addresses these tests use to the local test server. */
function serveLocally(...addresses: string[]): void {
  _setDialForTests((address) => (addresses.includes(address) ? "127.0.0.1" : address));
}

describe("policy", () => {
  it("reads PIXELCHECK_ALLOW_HOSTS entries as host or host:port", () => {
    const { rules, invalid } = parseAllowHosts("Staging.Internal, 10.0.0.5:8080 [fd00::1]:3000 fd00::2,  a/b  127.0.0.1:80");
    expect(rules).toEqual([
      { host: "staging.internal" },
      { host: "10.0.0.5", port: 8080 },
      { host: "[fd00::1]", port: 3000 },
      { host: "[fd00::2]" },
      { host: "127.0.0.1", port: 80 },
    ]);
    expect(invalid).toEqual(["a/b"]);
  });

  it("matches a rule on host, and on port when the rule names one", () => {
    const { rules } = parseAllowHosts("staging.internal, 10.0.0.5:8080");
    expect(hostAllowed(rules, "STAGING.internal.", 443)).toBe(true);
    expect(hostAllowed(rules, "10.0.0.5", 8080)).toBe(true);
    expect(hostAllowed(rules, "10.0.0.5", 8081)).toBe(false);
    expect(hostAllowed(rules, "other.internal", 443)).toBe(false);
  });

  it("reads the upstream proxy and NO_PROXY from the environment, in either case", () => {
    const up = upstreamFromEnv({ https_proxy: "proxy.corp:3128", HTTP_PROXY: "http://u:p@proxy.corp:8080", NO_PROXY: ".corp.example, 10.1.2.3:80" });
    expect(up.https?.href).toBe("http://proxy.corp:3128/");
    expect(up.http?.href).toBe("http://u:p@proxy.corp:8080/");
    expect(bypassesUpstream(up.noProxy, "api.corp.example", 443)).toBe(true);
    expect(bypassesUpstream(up.noProxy, "corp.example", 443)).toBe(true);
    expect(bypassesUpstream(up.noProxy, "10.1.2.3", 80)).toBe(true);
    expect(bypassesUpstream(up.noProxy, "10.1.2.3", 443)).toBe(false);
    expect(bypassesUpstream(up.noProxy, "example.com", 443)).toBe(false);
    expect(bypassesUpstream(["*"], "anything", 1)).toBe(true);
  });
});

describe("NO_PROXY with IPv6", () => {
  it("matches IPv6 entries, bare or in brackets, with or without a port", () => {
    const { noProxy } = upstreamFromEnv({ NO_PROXY: "fd00::1, [fd00::2]:8080, [fd00::3], fd00:0:0::4" });
    expect(bypassesUpstream(noProxy, "[fd00::1]", 443)).toBe(true);
    expect(bypassesUpstream(noProxy, "[fd00::2]", 8080)).toBe(true);
    expect(bypassesUpstream(noProxy, "[fd00::2]", 8081)).toBe(false);
    expect(bypassesUpstream(noProxy, "[fd00::3]", 80)).toBe(true);
    expect(bypassesUpstream(noProxy, "[fd00::4]", 80)).toBe(true);
    expect(bypassesUpstream(noProxy, "[fd00::5]", 80)).toBe(false);
  });
});

describe("judgeHost", () => {
  it("judges a name by the address it resolves to, and returns that address", async () => {
    expect(await judgeHost(policy(), "public.test", 443)).toEqual({ allow: true, address: "93.184.216.34" });
    expect(await judgeHost(policy(), "inside.test", 443)).toEqual({ allow: false, cls: "private", address: "10.0.0.5" });
  });

  it("refuses metadata under every setting, by name, by address and among other addresses", async () => {
    const open = policy({ allowPrivate: true, allowHosts: parseAllowHosts("meta.test, 169.254.169.254").rules });
    expect(await judgeHost(open, "meta.test", 80)).toMatchObject({ allow: false, cls: "metadata" });
    expect(await judgeHost(open, "169.254.169.254", 80)).toMatchObject({ allow: false, cls: "metadata" });
    expect(await judgeHost(open, "metadata.google.internal", 80)).toMatchObject({ allow: false, cls: "metadata" });
    expect(await judgeHost(open, "both-meta.test", 443)).toMatchObject({ allow: false, cls: "metadata" });
  });

  it("connects only to an address that passes when a name has several", async () => {
    expect(await judgeHost(policy(), "mixed.test", 443)).toEqual({ allow: true, address: "93.184.216.34" });
  });

  it("lets PIXELCHECK_ALLOW_PRIVATE and PIXELCHECK_ALLOW_HOSTS through, the latter by name, address and port", async () => {
    expect(await judgeHost(policy({ allowPrivate: true }), "inside.test", 443)).toEqual({ allow: true, address: "10.0.0.5" });
    const byName = policy({ allowHosts: parseAllowHosts("inside.test").rules });
    expect(await judgeHost(byName, "inside.test", 443)).toEqual({ allow: true, address: "10.0.0.5" });
    const byPort = policy({ allowHosts: parseAllowHosts("10.0.0.5:8080").rules });
    expect(await judgeHost(byPort, "inside.test", 8080)).toEqual({ allow: true, address: "10.0.0.5" });
    expect(await judgeHost(byPort, "inside.test", 8081)).toMatchObject({ allow: false, cls: "private" });
    expect(await judgeHost(byPort, "10.0.0.5", 8080)).toEqual({ allow: true, address: "10.0.0.5" });
  });

  it("judges literal addresses and localhost without resolving", async () => {
    expect(await judgeHost(policy(), "127.0.0.1", 80)).toMatchObject({ allow: false, cls: "loopback" });
    expect(await judgeHost(policy(), "[::1]", 80)).toMatchObject({ allow: false, cls: "loopback" });
    expect(await judgeHost(policy(), "localhost", 80)).toMatchObject({ allow: false, cls: "loopback" });
    expect(await judgeHost(policy(), "8.8.8.8", 53)).toEqual({ allow: true, address: "8.8.8.8" });
  });

  it("lets a name that does not resolve through without an address", async () => {
    expect(await judgeHost(policy(), "nowhere.test", 443)).toEqual({ allow: true });
  });
});

/** A plain HTTP server on 127.0.0.1 that records each request's Host header. */
async function target(): Promise<{ port: number; hosts: string[]; close: () => Promise<void> }> {
  const hosts: string[] = [];
  const server = http.createServer((req, res) => {
    hosts.push(String(req.headers.host));
    res.writeHead(200, { "content-type": "text/plain" }).end(`hello ${req.url}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: (server.address() as net.AddressInfo).port, hosts, close: () => new Promise((r) => server.close(() => r())) };
}

function authHeader(g: GuardProxy): string {
  return `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
}

function viaProxy(
  g: GuardProxy,
  url: string,
  auth = true,
  extra: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: proxy.hostname, port: Number(proxy.port), path: url, headers: { host: new URL(url).host, ...(auth ? { "proxy-authorization": authHeader(g) } : {}), ...extra }, agent: false },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function connectVia(g: GuardProxy, hostPort: string): Promise<{ status: number; socket: net.Socket }> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: Number(proxy.port), method: "CONNECT", path: hostPort, headers: { "proxy-authorization": authHeader(g) }, agent: false });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on("error", reject);
    req.end();
  });
}

describe("the guard proxy", () => {
  let t: Awaited<ReturnType<typeof target>>;
  let g: GuardProxy | undefined;
  beforeEach(async () => {
    t = await target();
  });
  afterEach(async () => {
    await g?.close();
    g = undefined;
    await t.close();
  });

  it("listens on 127.0.0.1 and asks for its own user name and password", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: parseAllowHosts("127.0.0.1").rules }) });
    expect(g.proxy.server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(g.proxy.username).not.toBe("");
    expect(g.proxy.password.length).toBeGreaterThanOrEqual(20);
    const res = await viaProxy(g, `http://127.0.0.1:${t.port}/`, false);
    expect(res.status).toBe(407);
    expect(t.hosts).toEqual([]);
  });

  it("refuses a plain request to a private address and records it", async () => {
    const seen: string[] = [];
    g = await startGuardProxy({ policy: policy(), onBlock: (b) => seen.push(b.target) });
    const res = await viaProxy(g, "http://inside.test/secret?x=1");
    expect(res.status).toBe(403);
    expect(res.headers["x-pixelcheck-blocked"]).toBe("private");
    expect(res.body).toContain("inside.test is a private network address");
    expect(g.blocked).toEqual([{ target: "http://inside.test/secret", cls: "private", address: "10.0.0.5" }]);
    expect(seen).toEqual(["http://inside.test/secret"]);
  });

  it("refuses a tunnel to the metadata endpoint, even with PIXELCHECK_ALLOW_PRIVATE", async () => {
    g = await startGuardProxy({ policy: policy({ allowPrivate: true }) });
    const { status, socket } = await connectVia(g, "169.254.169.254:80");
    socket.destroy();
    expect(status).toBe(403);
    // A literal metadata address is refused on its spelling, before any lookup.
    expect(g.blocked).toEqual([{ target: "169.254.169.254:80", cls: "metadata" }]);
  });

  it("connects to the address it judged, not to a second lookup of the name", async () => {
    // site.test resolves only through the test resolver; the system
    // resolver does not know it, so a second lookup would fail.
    serveLocally("203.0.113.10");
    g = await startGuardProxy({ policy: policy() });
    const res = await viaProxy(g, `http://site.test:${t.port}/page`);
    expect(res.status).toBe(200);
    expect(res.body).toBe("hello /page");
    expect(t.hosts).toEqual([`site.test:${t.port}`]);
    expect(g.blocked).toEqual([]);
  });

  it("opens an allowed tunnel and carries bytes both ways", async () => {
    serveLocally("203.0.113.10");
    g = await startGuardProxy({ policy: policy() });
    const { status, socket } = await connectVia(g, `site.test:${t.port}`);
    expect(status).toBe(200);
    const reply = await new Promise<string>((resolve) => {
      let got = "";
      socket.on("data", (d) => {
        got += d;
        if (got.includes("hello /tunnel")) resolve(got);
      });
      socket.write(`GET /tunnel HTTP/1.1\r\nHost: site.test:${t.port}\r\nConnection: close\r\n\r\n`);
    });
    socket.destroy();
    expect(reply).toMatch(/^HTTP\/1\.1 200/);
  });

  it("forwards through an http:// upstream proxy with its login, and around it for NO_PROXY", async () => {
    const upstreamSaw: string[] = [];
    const upstream = http.createServer((req, res) => {
      upstreamSaw.push(`${req.method} ${req.url} ${req.headers["proxy-authorization"] ?? "-"}`);
      res.writeHead(200).end("from upstream");
    });
    upstream.on("connect", (req, socket) => {
      upstreamSaw.push(`CONNECT ${req.url} ${req.headers["proxy-authorization"] ?? "-"}`);
      if (!req.url?.endsWith(":80")) {
        socket.end("HTTP/1.1 200 Connection Established\r\n\r\n");
        return;
      }
      // A plain request comes through a tunnel to the address, with the
      // page's own Host header inside it.
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.once("data", (d: Buffer) => {
        const [line, ...rest] = d.toString("latin1").split("\r\n");
        upstreamSaw.push(`inside: ${line} ${rest.find((h) => /^host:/i.test(h)) ?? "-"}`);
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfrom upstream");
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const upPort = (upstream.address() as net.AddressInfo).port;
    try {
      const up = new URL(`http://user:pa%3Ass@127.0.0.1:${upPort}`);
      g = await startGuardProxy({
        policy: policy({ upstream: { http: up, https: up, noProxy: ["direct.test"] } }),
      });
      // direct.test is a public site named in NO_PROXY, served by the local test server.
      _setResolverForTests(async (h) => (h === "direct.test" ? ["203.0.113.11"] : ["93.184.216.34"]));
      serveLocally("203.0.113.11");
      const res = await viaProxy(g, "http://public.test/a");
      expect(res.body).toBe("from upstream");
      const { status, socket } = await connectVia(g, "public.test:443");
      socket.destroy();
      expect(status).toBe(200);
      const login = `Basic ${Buffer.from("user:pa:ss").toString("base64")}`;
      // The proxy gets the address the guard judged, never the name.
      expect(upstreamSaw).toEqual([
        `CONNECT 93.184.216.34:80 ${login}`,
        "inside: GET /a HTTP/1.1 host: public.test",
        `CONNECT 93.184.216.34:443 ${login}`,
      ]);
      const direct = await viaProxy(g, `http://direct.test:${t.port}/d`);
      expect(direct.body).toBe("hello /d");
      expect(upstreamSaw).toHaveLength(3);
    } finally {
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("reaches allowed loopback directly, never through the upstream proxy", async () => {
    const upstreamSaw: string[] = [];
    const upstream = http.createServer((req, res) => {
      upstreamSaw.push(`${req.method} ${req.url}`);
      res.writeHead(502).end();
    });
    upstream.on("connect", (req, socket) => {
      upstreamSaw.push(`CONNECT ${req.url}`);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    try {
      const up = new URL(`http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}`);
      g = await startGuardProxy({ policy: policy({ upstream: { http: up, https: up, noProxy: [] } }) });
      // The page's own request, as the browser marks it.
      const res = await viaProxy(g, `http://localhost:${t.port}/dev`, true, { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" });
      expect(res.body).toBe("hello /dev");
      const { status, socket } = await connectVia(g, `127.0.0.1:${t.port}`);
      socket.destroy();
      expect(status).toBe(200);
      expect(upstreamSaw).toEqual([]);
    } finally {
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("starts with an upstream it cannot chain, and refuses what would need it", async () => {
    g = await startGuardProxy({ policy: policy({ upstream: { https: new URL("socks5://127.0.0.1:1080"), noProxy: [] } }) });
    const { status, socket } = await connectVia(g, "public.test:443");
    socket.destroy();
    expect(status).toBe(502);
    expect(g.failed).toEqual([
      { target: "public.test:443", via: "socks5://127.0.0.1:1080", from: "environment", reason: UNSUPPORTED_UPSTREAM },
    ]);
  });

  it("stops listening on close", async () => {
    g = await startGuardProxy({ policy: policy() });
    const port = Number(new URL(g.proxy.server).port);
    await g.close();
    await g.close();
    await expect(
      new Promise((resolve, reject) => {
        const s = net.connect(port, "127.0.0.1", () => resolve(s));
        s.on("error", reject);
      }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe("assertSafeUrlResolved", () => {
  it("refuses a public-looking name that resolves to a private address, and says so", async () => {
    const err = await assertSafeUrlResolved("https://inside.test/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as Error).message.split("\n")[0]).toContain("resolves to 10.0.0.5");
    expect((err as Error).message).toContain("PIXELCHECK_ALLOW_HOSTS=inside.test");
  });

  it("says which PIXELCHECK_ALLOW_HOSTS entries it could not read", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "inside.test/app, 10.0.0.9");
    const err = await assertSafeUrlResolved("https://inside.test/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as Error).message).toContain(
      'PIXELCHECK_ALLOW_HOSTS has an entry that is not host or host:port and was ignored: "inside.test/app".',
    );
  });

  it("refuses a name that resolves to metadata even with PIXELCHECK_ALLOW_PRIVATE", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "1");
    const err = await assertSafeUrlResolved("http://meta.test/").catch((e: unknown) => e);
    expect((err as Error).message).toContain("cloud metadata");
  });

  it("lets PIXELCHECK_ALLOW_HOSTS open a named private host or address, and nothing else", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "inside.test, 10.0.0.7:8080");
    await expect(assertSafeUrlResolved("https://inside.test/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("http://10.0.0.7:8080/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("http://10.0.0.7:8081/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertSafeUrlResolved("http://10.0.0.8/")).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it("passes public names and names that do not resolve, and keeps the scheme checks", async () => {
    await expect(assertSafeUrlResolved("https://public.test/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("https://nowhere.test/")).resolves.toBeUndefined();
    await expect(assertSafeUrlResolved("file:///etc/passwd")).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});

describe("the reply's notice", () => {
  it("lists each refused target once, says how to allow it, and leaves out the hint for metadata alone", () => {
    const text = blockedNotice([
      { target: "http://10.0.0.5/a.png", cls: "private", address: "10.0.0.5" },
      { target: "http://10.0.0.5/a.png", cls: "private", address: "10.0.0.5" },
      { target: "inside.test:443", cls: "private", address: "10.0.0.5" },
    ])!;
    expect(text).toContain("2 addresses");
    expect(text).toContain("- http://10.0.0.5 (a private network address)");
    expect(text).toContain("- inside.test:443 (a private network address, resolved to 10.0.0.5)");
    expect(text).toContain("PIXELCHECK_ALLOW_HOSTS");
    const meta = blockedNotice([{ target: "169.254.169.254:80", cls: "metadata", address: "169.254.169.254" }])!;
    expect(meta).toContain("a cloud metadata endpoint");
    expect(meta).not.toContain("PIXELCHECK_ALLOW");
    expect(blockedNotice([])).toBeUndefined();
  });

  it("names PIXELCHECK_ALLOW_HOSTS entries it could not read", () => {
    const text = blockedNotice([{ target: "http://10.0.0.5/", cls: "private" }], ["staging/internal"])!;
    expect(text).toContain('PIXELCHECK_ALLOW_HOSTS has an entry that is not host or host:port and was ignored: "staging/internal".');
    expect(blockedNotice([{ target: "http://10.0.0.5/", cls: "private" }], [])).not.toContain("was ignored");
  });

  it("stops at ten lines", () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ target: `http://10.0.0.${i}/`, cls: "private" as const }));
    const text = blockedNotice(many)!;
    expect(text).toContain("- and 3 more.");
    expect(text.split("\n").filter((l) => l.startsWith("- http"))).toHaveLength(10);
  });
});

describe("a tool call through the server", () => {
  it("runs inside a guard scope, says what was refused, and closes its proxies", async () => {
    let proxy: GuardProxy | undefined;
    let scoped = false;
    const tool = {
      name: "probe",
      handler: async () => {
        scoped = currentNetGuard() !== undefined;
        proxy = await startScopedGuardProxy();
        await viaProxy(proxy!, "http://inside.test/x");
        return textResult("done");
      },
    };
    const handle = makeCallToolHandler(
      { get: (n: string) => (n === "probe" ? (tool as never) : undefined) },
      () => undefined,
      () => null,
      () => null,
    );
    const reply = (await handle({ method: "tools/call", params: { name: "probe", arguments: {} } }, {
      signal: new AbortController().signal,
      requestId: 1,
      sendNotification: async () => {},
      sendRequest: async () => ({}) as never,
    } as never)) as { content: Array<{ type: string; text: string }> };
    expect(scoped).toBe(true);
    expect(reply.content[0]!.text).toBe("done");
    expect(reply.content.map((c) => c.text).join("\n")).toContain("- http://inside.test (a private network address, resolved to 10.0.0.5)");
    const port = Number(new URL(proxy!.proxy.server).port);
    await expect(
      new Promise((resolve, reject) => {
        const s = net.connect(port, "127.0.0.1", () => resolve(s));
        s.on("error", reject);
      }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });

  it("names unreadable PIXELCHECK_ALLOW_HOSTS entries in the reply's notice", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "inside.test:http");
    const tool = {
      name: "probe",
      handler: async () => {
        const proxy = await startScopedGuardProxy();
        await viaProxy(proxy!, "http://inside.test/x");
        return textResult("done");
      },
    };
    const handle = makeCallToolHandler(
      { get: (n: string) => (n === "probe" ? (tool as never) : undefined) },
      () => undefined,
      () => null,
      () => null,
    );
    const reply = (await handle({ method: "tools/call", params: { name: "probe", arguments: {} } }, {
      signal: new AbortController().signal,
      requestId: 1,
      sendNotification: async () => {},
      sendRequest: async () => ({}) as never,
    } as never)) as { content: Array<{ type: string; text: string }> };
    expect(reply.content.map((c) => c.text).join("\n")).toContain(
      'PIXELCHECK_ALLOW_HOSTS has an entry that is not host or host:port and was ignored: "inside.test:http".',
    );
  });

  it("is outside a scope when called directly, as the CLI and library do", async () => {
    expect(currentNetGuard()).toBeUndefined();
    expect(await startScopedGuardProxy()).toBeUndefined();
  });
});
