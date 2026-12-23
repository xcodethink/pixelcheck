/**
 * The network guard and the upstream proxy (HTTPS_PROXY / HTTP_PROXY /
 * ALL_PROXY, or a persona's proxy).
 *
 * An upstream the guard cannot chain (socks5://, https://) used to stop the
 * guard from starting, so every tool call failed, even for a page on this
 * machine, which never goes through the upstream. Now the guard starts; a
 * request that would need that upstream is refused and recorded, never sent
 * around it. A request the upstream fails (it is down, or refuses) is
 * recorded too, and the reply names the proxy, not the page's address.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { gotoChecked, GuardRefusedPageError, UpstreamProxyError } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import {
  _setDialForTests,
  _setRequestTimeoutForTests,
  startGuardProxy,
  UNSUPPORTED_UPSTREAM,
  type BlockedRequest,
  type FailedRequest,
  type GuardProxy,
} from "../src/core/net-guard/proxy.js";
import { currentNetGuard, failedNotice, runWithNetGuard, startScopedGuardProxy } from "../src/core/net-guard/scope.js";
import { textResult } from "../src/mcp/result.js";
import { makeCallToolHandler } from "../src/mcp/server.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

const SOCKS = new URL("socks5://127.0.0.1:1080");

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "public.test") return ["93.184.216.34"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(() => {
  _setResolverForTests(null);
  _setDialForTests(null);
  vi.unstubAllEnvs();
});

/** Fetch Metadata the browser sends with a page's own request. */
const OWN = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };

function authHeader(g: GuardProxy): string {
  return `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
}

function viaProxy(
  g: GuardProxy,
  url: string,
  extra: http.OutgoingHttpHeaders = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: proxy.hostname, port: Number(proxy.port), path: url, headers: { host: new URL(url).host, "proxy-authorization": authHeader(g), ...extra }, agent: false },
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

function connectVia(g: GuardProxy, hostPort: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; socket: net.Socket }> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: Number(proxy.port), method: "CONNECT", path: hostPort, headers: { "proxy-authorization": authHeader(g) }, agent: false });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, headers: res.headers, socket }));
    req.on("error", reject);
    req.end();
  });
}

function listen(server: http.Server | net.Server): Promise<number> {
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port)));
}

function close(server: http.Server | net.Server): Promise<void> {
  return new Promise((r) => server.close(() => r()));
}

/** A port on 127.0.0.1 with nothing listening. */
async function deadPort(): Promise<number> {
  const s = net.createServer();
  const port = await listen(s);
  await close(s);
  return port;
}

describe("an upstream the guard cannot chain", () => {
  let g: GuardProxy | undefined;
  afterEach(async () => {
    await g?.close();
    g = undefined;
  });

  it("does not stop the guard, and a page on this machine still opens", async () => {
    const local = http.createServer((req, res) => res.writeHead(200).end(`hello ${req.url}`));
    const port = await listen(local);
    try {
      g = await startGuardProxy({ policy: policy({ upstream: { https: SOCKS, http: SOCKS, noProxy: [] } }) });
      expect((await viaProxy(g, `http://localhost:${port}/dev`, OWN)).body).toBe("hello /dev");
      const { status, socket } = await connectVia(g, `127.0.0.1:${port}`);
      socket.destroy();
      expect(status).toBe(200);
      expect(g.failed).toEqual([]);
    } finally {
      await close(local);
    }
  });

  it("refuses a request to another machine instead of going around the proxy, and records it", async () => {
    const seen: FailedRequest[] = [];
    g = await startGuardProxy({ policy: policy({ upstream: { https: SOCKS, http: SOCKS, noProxy: [] } }), onFail: (f) => seen.push(f) });
    const plain = await viaProxy(g, "http://public.test/page?q=1");
    expect(plain.status).toBe(502);
    expect(plain.headers["x-pixelcheck-failed"]).toBe("upstream");
    expect(plain.body).toBe(`PixelCheck could not reach public.test: the proxy ${UNSUPPORTED_UPSTREAM}.`);
    const tunnel = await connectVia(g, "public.test:443");
    tunnel.socket.destroy();
    expect(tunnel.status).toBe(502);
    const expected: FailedRequest[] = [
      { target: "http://public.test/page", via: "socks5://127.0.0.1:1080", from: "environment", reason: UNSUPPORTED_UPSTREAM },
      { target: "public.test:443", via: "socks5://127.0.0.1:1080", from: "environment", reason: UNSUPPORTED_UPSTREAM },
    ];
    expect(g.failed).toEqual(expected);
    expect(seen).toEqual(expected);
    expect(g.blocked).toEqual([]);
  });

  it("says when it is the persona's proxy", async () => {
    g = await startGuardProxy({ policy: policy(), upstream: new URL("https://proxy.example:8443") });
    (await connectVia(g, "public.test:443")).socket.destroy();
    expect(g.failed).toEqual([
      { target: "public.test:443", via: "https://proxy.example:8443", from: "persona", reason: UNSUPPORTED_UPSTREAM },
    ]);
  });
});

describe("an upstream that fails", () => {
  let g: GuardProxy | undefined;
  afterEach(async () => {
    await g?.close();
    g = undefined;
  });

  it("does not give the proxy's address in the page it answers with", async () => {
    const port = await deadPort();
    const dead = new URL(`http://127.0.0.1:${port}`);
    g = await startGuardProxy({ policy: policy({ upstream: { https: dead, http: dead, noProxy: [] } }) });
    const plain = await viaProxy(g, "http://public.test/x");
    expect(plain.status).toBe(502);
    expect(plain.body).toBe("PixelCheck could not reach public.test: the proxy refused the connection: nothing is listening there.");
    expect(plain.body).not.toContain(String(port));
    // The reply names it, from the record.
    expect(g.failed[0]?.via).toBe(`http://127.0.0.1:${port}`);
  });

  it("does not pass Node's message for an error it has no words for to the page", async () => {
    // Node's message for such an error can give the proxy's address and port
    // (`connect EHOSTUNREACH 10.0.0.5:3128`). A proxy that answers with bytes
    // that are not HTTP gives one of those errors on every machine.
    const upstream = net.createServer((socket) => socket.once("data", () => socket.end("not a proxy\r\n\r\n")));
    const port = await listen(upstream);
    try {
      const up = new URL(`http://127.0.0.1:${port}`);
      g = await startGuardProxy({ policy: policy({ upstream: { https: up, http: up, noProxy: [] } }) });
      const plain = await viaProxy(g, "http://public.test/x");
      expect(plain.status).toBe(502);
      expect(plain.body).toBe("PixelCheck could not reach public.test: the proxy failed.");
      // The reply still gets Node's message, from the record.
      expect(g.failed[0]?.reason).toMatch(/^failed: \S/);
      expect(g.failed[0]?.via).toBe(`http://127.0.0.1:${port}`);
    } finally {
      await close(upstream);
    }
  });

  it("records a proxy with nothing listening, for tunnels and plain requests, without its login", async () => {
    const dead = new URL(`http://user:s3cret@127.0.0.1:${await deadPort()}`);
    g = await startGuardProxy({ policy: policy({ upstream: { https: dead, http: dead, noProxy: [] } }) });
    const tunnel = await connectVia(g, "public.test:443");
    tunnel.socket.destroy();
    expect(tunnel.status).toBe(502);
    const plain = await viaProxy(g, "http://public.test/x");
    expect(plain.status).toBe(502);
    expect(plain.headers["x-pixelcheck-failed"]).toBe("upstream");
    const via = `http://127.0.0.1:${dead.port}`;
    expect(g.failed).toEqual([
      { target: "public.test:443", via, from: "environment", reason: "refused the connection: nothing is listening there" },
      { target: "http://public.test/x", via, from: "environment", reason: "refused the connection: nothing is listening there" },
    ]);
    expect(JSON.stringify(g.failed)).not.toContain("s3cret");
  });

  it("records the status a proxy answered instead of connecting", async () => {
    const upstream = http.createServer();
    upstream.on("connect", (_req, socket: net.Socket) => {
      socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
    });
    const port = await listen(upstream);
    try {
      const up = new URL(`http://127.0.0.1:${port}`);
      g = await startGuardProxy({ policy: policy({ upstream: { https: up, noProxy: [] } }) });
      const tunnel = await connectVia(g, "public.test:443");
      tunnel.socket.destroy();
      expect(tunnel.status).toBe(502);
      expect(g.failed).toEqual([
        { target: "public.test:443", via: `http://127.0.0.1:${port}`, from: "environment", reason: "answered 407 instead of connecting" },
      ]);
    } finally {
      await close(upstream);
    }
  });

  it("records a proxy that answers 407 to a plain request, and does not pass its page on", async () => {
    const upstream = http.createServer((_req, res) => {
      res
        .writeHead(407, { "proxy-authenticate": 'Basic realm="corp"', "content-type": "text/html" })
        .end("<h1>Corporate proxy login</h1>");
    });
    const port = await listen(upstream);
    try {
      const up = new URL(`http://127.0.0.1:${port}`);
      g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up, noProxy: [] } }) });
      const plain = await viaProxy(g, "http://public.test/x");
      expect(plain.status).toBe(502);
      expect(plain.headers["x-pixelcheck-failed"]).toBe("upstream");
      expect(plain.headers["proxy-authenticate"]).toBeUndefined();
      expect(plain.body).not.toContain("Corporate proxy login");
      expect(g.failed).toEqual([
        {
          target: "http://public.test/x",
          via: `http://127.0.0.1:${port}`,
          from: "environment",
          reason: "answered 407 instead of fetching the page",
        },
      ]);
    } finally {
      await close(upstream);
    }
  });

  it("does not blame the proxy when the page's answer stalls after it began", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
    });
    const port = await listen(upstream);
    _setRequestTimeoutForTests(200);
    try {
      const up = new URL(`http://127.0.0.1:${port}`);
      g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up, noProxy: [] } }) });
      const plain = await viaProxy(g, "http://public.test/x");
      expect(plain.status).toBe(200);
      expect(plain.body).toBe("partial");
      expect(g.failed).toEqual([]);
    } finally {
      _setRequestTimeoutForTests(null);
      upstream.closeAllConnections();
      await close(upstream);
    }
  });

  it("does not record a failure when no upstream is in the way", async () => {
    _setDialForTests((address) => (address === "203.0.113.10" ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    const tunnel = await connectVia(g, `203.0.113.10:${await deadPort()}`);
    tunnel.socket.destroy();
    expect(tunnel.status).toBe(502);
    expect(g.failed).toEqual([]);
  });
});

describe("failedNotice", () => {
  const entry = (target: string, over: Partial<FailedRequest> = {}): FailedRequest => ({
    target,
    via: "socks5://127.0.0.1:1080",
    from: "environment",
    reason: UNSUPPORTED_UPSTREAM,
    ...over,
  });

  it("is undefined when nothing failed", () => {
    expect(failedNotice([])).toBeUndefined();
  });

  it("names the proxy, where it was set, each place once, and what to do", () => {
    expect(failedNotice([entry("https-host.test:443"), entry("http://a.test/x"), entry("http://a.test/y")])).toBe(
      "Network guard: requests to other machines go through the proxy socks5://127.0.0.1:1080 " +
        "(set by HTTPS_PROXY, HTTP_PROXY or ALL_PROXY in the PixelCheck MCP server's environment), " +
        `and it ${UNSUPPORTED_UPSTREAM}, so these addresses were not reached:\n` +
        "- https-host.test:443\n- http://a.test\n" +
        "Set those to an http:// proxy, or name hosts to reach directly in NO_PROXY, and restart the server. " +
        "Pages on this machine do not go through it.",
    );
  });

  it("tells a persona's proxy and a proxy that is down apart", () => {
    const text = failedNotice([
      entry("x.test:443", { from: "persona", via: "https://p.example:8443" }),
      entry("y.test:443", { via: "http://127.0.0.1:9", reason: "did not answer" }),
    ])!;
    const [persona, down] = text.split("\nNetwork guard: ");
    expect(persona).toContain("the proxy https://p.example:8443 (the persona's proxy)");
    expect(persona).toContain("so this address was not reached:\n- x.test:443\nGive the persona an http:// proxy, or none.");
    expect(down).toContain("the proxy http://127.0.0.1:9 (set by HTTPS_PROXY");
    expect(down).toContain("and it did not answer, so this address was not reached:\n- y.test:443\n");
    expect(down).toContain("Check that the proxy is running and reachable from this machine, then retry.");
  });

  it("lists at most ten places", () => {
    const text = failedNotice(Array.from({ length: 13 }, (_, i) => entry(`h${i}.test:443`)))!;
    expect(text).toContain("- h9.test:443\n- and 3 more.\n");
    expect(text).not.toContain("h10.test");
  });
});

describe("a tool call through the server", () => {
  it("says which proxy could not carry the page's requests", async () => {
    // Clear first, then set: on Windows environment names ignore case, so
    // clearing all_proxy after setting ALL_PROXY would clear it too.
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "all_proxy"]) {
      vi.stubEnv(name, "");
    }
    vi.stubEnv("ALL_PROXY", "socks5://127.0.0.1:1080");
    const tool = {
      name: "probe",
      handler: async () => {
        const g = await startScopedGuardProxy();
        await viaProxy(g!, "http://public.test/x");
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
    expect(reply.content[0]!.text).toBe("done");
    const text = reply.content.map((c) => c.text).join("\n");
    expect(text).toContain("Network guard: requests to other machines go through the proxy socks5://127.0.0.1:1080");
    expect(text).toContain("so this address was not reached:\n- http://public.test\n");
  });
});

describe("opening a page the upstream proxy could not carry", () => {
  const SOCKS_FAIL: FailedRequest = { target: "example.test:443", via: "socks5://127.0.0.1:1080", from: "environment", reason: UNSUPPORTED_UPSTREAM };
  const DOWN: FailedRequest = {
    target: "http://example.test/",
    via: "http://127.0.0.1:3128",
    from: "environment",
    reason: "refused the connection: nothing is listening there",
  };

  const TOP = { frame: "top" };

  /**
   * A page whose goto reports its own top-level request, as Playwright's
   * page events do, records `failed` and `blocked` in the guard scope, as
   * the guard does, then answers or throws.
   */
  function fakePage(outcome: { failed?: FailedRequest[]; blocked?: BlockedRequest[]; answer?: unknown; error?: Error }) {
    const visited: string[] = [];
    const onRequest: Array<(req: unknown) => void> = [];
    const goto = vi.fn(async (url: string) => {
      visited.push(url);
      if (url === "about:blank") return null;
      const req = { url: () => url, isNavigationRequest: () => true, frame: () => TOP, redirectedFrom: () => null };
      for (const fn of onRequest) fn(req);
      for (const f of outcome.failed ?? []) currentNetGuard()?.failed.push(f);
      for (const b of outcome.blocked ?? []) currentNetGuard()?.blocked.push(b);
      if (outcome.error) throw outcome.error;
      return outcome.answer ?? null;
    });
    const on = (event: string, fn: (x: unknown) => void): void => {
      if (event === "request") onRequest.push(fn);
    };
    return { page: { goto, on, mainFrame: () => TOP } as never, visited };
  }
  const inScope = <T>(fn: () => Promise<T>): Promise<T> => runWithNetGuard(policy(), fn).result;
  const tunnelError = new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://example.test/");

  it("names a proxy the guard cannot chain instead of the browser's tunnel error", async () => {
    const { page, visited } = fakePage({ failed: [SOCKS_FAIL], error: tunnelError });
    const err = (await inScope(() => gotoChecked(page, "https://example.test/")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message.split("\n")).toEqual([
      `Could not open https://example.test/: the proxy socks5://127.0.0.1:1080 ${UNSUPPORTED_UPSTREAM}.`,
      "Detail: Set HTTPS_PROXY, HTTP_PROXY or ALL_PROXY to an http:// proxy, or name the host in NO_PROXY. " +
        "page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://example.test/",
    ]);
    expect(visited).toEqual(["https://example.test/", "about:blank"]);
  });

  it("names a proxy that is down instead of the guard's empty 502 page", async () => {
    const answer = { url: () => "http://example.test/", headers: () => ({ "x-pixelcheck-failed": "upstream" }) };
    const { page } = fakePage({ failed: [DOWN], answer });
    const err = (await inScope(() => gotoChecked(page, "http://example.test/")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message.split("\n")).toEqual([
      "Could not open http://example.test/: the proxy http://127.0.0.1:3128 refused the connection: nothing is listening there.",
      "Detail: Check that the proxy (HTTPS_PROXY, HTTP_PROXY or ALL_PROXY) is running and reachable from this machine, then retry.",
    ]);
  });

  it("tells the persona's proxy apart", async () => {
    const { page } = fakePage({ failed: [{ ...SOCKS_FAIL, from: "persona" }], error: tunnelError });
    const err = (await inScope(() => gotoChecked(page, "https://example.test/")).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("Detail: Set the persona's proxy to an http:// proxy, or none.");
  });

  it("says the guard refused the page when it did, even if the proxy also failed", async () => {
    const { page } = fakePage({ failed: [SOCKS_FAIL], blocked: [{ target: "example.test:443", cls: "private", address: "10.0.0.1" }], error: tunnelError });
    await expect(inScope(() => gotoChecked(page, "https://example.test/"))).rejects.toBeInstanceOf(GuardRefusedPageError);
  });

  it("does not blame the page on another request the guard refused", async () => {
    const { page } = fakePage({ failed: [SOCKS_FAIL], blocked: [{ target: "10.0.0.1:443", cls: "private" }], error: tunnelError });
    await expect(inScope(() => gotoChecked(page, "https://example.test/"))).rejects.toBeInstanceOf(UpstreamProxyError);
  });

  it("does not blame the page on another request the proxy could not carry", async () => {
    const elsewhere: FailedRequest = { ...SOCKS_FAIL, target: "cdn.example.test:443" };
    const { page } = fakePage({ failed: [elsewhere], error: tunnelError });
    await expect(inScope(() => gotoChecked(page, "https://example.test/"))).rejects.toBe(tunnelError);
  });

  it("ignores the failure header from a site when the proxy carried it", async () => {
    const answer = { url: () => "http://example.test/", headers: () => ({ "x-pixelcheck-failed": "upstream" }) };
    const { page } = fakePage({ answer });
    await expect(inScope(() => gotoChecked(page, "http://example.test/"))).resolves.toBe(answer);
  });

  it("ignores the failure header from a site when only another request failed", async () => {
    const answer = { url: () => "http://example.test/", headers: () => ({ "x-pixelcheck-failed": "upstream" }) };
    const { page } = fakePage({ failed: [{ ...DOWN, target: "http://cdn.example.test/lib.js" }], answer });
    await expect(inScope(() => gotoChecked(page, "http://example.test/"))).resolves.toBe(answer);
  });

  it("does not count a failure recorded before this navigation", async () => {
    const { page } = fakePage({ error: tunnelError });
    await expect(
      inScope(async () => {
        currentNetGuard()?.failed.push(SOCKS_FAIL);
        return gotoChecked(page, "https://example.test/");
      }),
    ).rejects.toBe(tunnelError);
  });
});
