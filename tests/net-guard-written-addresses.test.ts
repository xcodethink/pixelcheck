/**
 * Addresses the user wrote: `base_url`, a scenario's `start_url` and step
 * URLs, the URL given to a command. A command-line run opens them without a
 * setting, whatever kind of address they are, on their port and no other.
 * What the pages of the run reach beyond them is judged as before.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests, judgeHost } from "../src/core/net-guard/judge.js";
import { _setLookupKeepForTests } from "../src/core/net-guard/lookups.js";
import { _setOwnAddressesForTests } from "../src/core/net-guard/own-addresses.js";
import { writtenRules, type NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { closeScope, runInNetGuardScope, newNetGuardScope, runWithNetGuard, startScopedGuardProxy, type NetGuardScope } from "../src/core/net-guard/scope.js";
import type { GuardProxy } from "../src/core/net-guard/proxy.js";
import { assertSafeUrlResolved, UnsafeUrlError } from "../src/core/url-guard.js";

const NAMES: Record<string, string[]> = {
  "myapp.test": ["127.0.0.1"],
  "other.test": ["127.0.0.1"],
  "lan.test": ["10.0.0.7"],
  "linklocal.test": ["169.254.7.7"],
  "metadata-name.test": ["169.254.169.254"],
  "site.test": ["203.0.113.10"],
  "both.test": ["127.0.0.1", "::1"],
};

function policy(urls: string[], over: Partial<NetGuardPolicy> = {}): NetGuardPolicy {
  return { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] }, written: writtenRules(urls), run: true, ...over };
}

beforeEach(() => {
  _setResolverForTests(async (host) => {
    const found = NAMES[host];
    if (found) return found;
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
  _setOwnAddressesForTests(["127.0.0.1", "::1", "192.168.77.50"]);
});
afterEach(() => {
  _setResolverForTests(null);
  _setOwnAddressesForTests(null);
  _setLookupKeepForTests(null);
  vi.unstubAllEnvs();
});

describe("writtenRules", () => {
  it("takes the host and port of each URL, and both web ports of one written without a port", () => {
    expect(writtenRules(["http://10.0.0.5:8080/x?y#z"])).toEqual([{ host: "10.0.0.5", port: 8080 }]);
    expect(writtenRules(["https://Staging.Internal./"])).toEqual([
      { host: "staging.internal", port: 80 },
      { host: "staging.internal", port: 443 },
    ]);
  });

  it("leaves out what is not an http(s) address, and gives each address once", () => {
    expect(writtenRules(["", "not a url", "file:///etc/passwd", "ftp://10.0.0.5/", "http://10.0.0.5:81/a", "http://10.0.0.5:81/b"])).toEqual([
      { host: "10.0.0.5", port: 81 },
    ]);
  });
});

describe("judgeHost with written addresses", () => {
  const opens = async (written: string, host: string, port: number, over?: Partial<NetGuardPolicy>): Promise<boolean> =>
    (await judgeHost(policy([written], over), host, port)).allow;

  it("opens a written private, shared or link-local address on its port only", async () => {
    for (const host of ["10.0.0.5", "100.64.1.2", "169.254.7.7", "[fd00::5]"]) {
      expect(await opens(`http://${host}:8080/`, host, 8080), host).toBe(true);
      expect(await opens(`http://${host}:8080/`, host, 8081), host).toBe(false);
    }
    expect(await opens("http://10.0.0.5:8080/", "10.0.0.6", 8080)).toBe(false);
  });

  it("opens a written name at a private address or on this machine, but not at a link-local address", async () => {
    expect(await opens("http://lan.test/", "lan.test", 80)).toBe(true);
    // Clouds run internal services there: only the address itself opens one.
    expect(await opens("http://linklocal.test:9000/", "linklocal.test", 9000)).toBe(false);
    expect(await opens("http://myapp.test:3000/", "myapp.test", 3000)).toBe(true);
    expect(await opens("http://myapp.test:3000/", "myapp.test", 3001)).toBe(false);
  });

  it("opens a written address of this machine under its other spellings, but not under a name nobody wrote", async () => {
    for (const written of ["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "app.localhost", "192.168.77.50"]) {
      for (const host of ["localhost", "127.0.0.1", "[::1]", "0.0.0.0", "app.localhost", "192.168.77.50"]) {
        expect(await opens(`http://${written}:3000/`, host, 3000), `${written} then ${host}`).toBe(true);
        expect(await opens(`http://${written}:3000/`, host, 3001), `${written} then ${host}, another port`).toBe(false);
      }
      expect(await opens(`http://${written}:3000/`, "other.test", 3000), `${written} then other.test`).toBe(false);
    }
    // A name written for this machine opens that name only.
    expect(await opens("http://myapp.test:3000/", "other.test", 3000)).toBe(false);
  });

  it("never opens cloud metadata, under any spelling or name", async () => {
    for (const host of ["169.254.169.254", "metadata.google.internal", "metadata-name.test", "[fd00:ec2::254]", "[::ffff:169.254.169.254]"]) {
      const verdict = await judgeHost(policy([`http://${host}/`], { allowPrivate: true }), host.startsWith("[::ffff") ? "[::ffff:a9fe:a9fe]" : host, 80);
      expect(verdict, host).toMatchObject({ allow: false, cls: "metadata" });
    }
  });

  it("does not open this machine under PIXELCHECK_BLOCK_LOOPBACK=1", async () => {
    for (const host of ["localhost", "127.0.0.1", "0.0.0.0", "myapp.test", "192.168.77.50"]) {
      expect(await opens(`http://${host}:3000/`, host, 3000, { blockLoopback: true }), host).toBe(false);
    }
    expect(await opens("http://10.0.0.5:3000/", "10.0.0.5", 3000, { blockLoopback: true })).toBe(true);
  });

  it("refuses a written name that led to a public address and then turns to a private one", async () => {
    _setLookupKeepForTests(0);
    const names = new Set<string>();
    const p = policy(["http://site.test/"]);
    expect(await judgeHost(p, "site.test", 80, names)).toMatchObject({ allow: true, address: "203.0.113.10" });
    for (const [address, cls] of [["10.0.0.7", "private"], ["127.0.0.1", "loopback"], ["169.254.7.7", "link-local"]] as const) {
      _setResolverForTests(async () => [address]);
      expect(await judgeHost(p, "site.test", 80, names), address).toMatchObject({ allow: false, cls });
    }
  });

  it("changes nothing for a guard that was given no written address", async () => {
    const plain: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };
    for (const host of ["10.0.0.5", "localhost", "myapp.test", "lan.test"]) {
      expect((await judgeHost(plain, host, 80)).allow, host).toBe(false);
    }
  });
});

describe("the check of an address before it is opened", () => {
  const check = (urls: string[], url: string): Promise<void> =>
    runInNetGuardScope(newNetGuardScope(policy(urls)), () => assertSafeUrlResolved(url));

  it("lets a written address through, and still refuses the others", async () => {
    for (const url of ["http://10.0.0.5:8080/a", "http://0.0.0.0:3000/", "http://app.localhost:3000/", "http://myapp.test:3000/", "http://lan.test/", "http://169.254.7.7/"]) {
      await expect(check([url], url), url).resolves.toBeUndefined();
      await expect(check(["http://elsewhere.test/"], url), url).rejects.toBeInstanceOf(UnsafeUrlError);
    }
    await expect(check(["http://169.254.169.254/"], "http://169.254.169.254/")).rejects.toThrow(/metadata/);
  });

  it("says how to allow an address without speaking of an MCP server", async () => {
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "");
    for (const url of ["http://10.0.0.9/", "http://169.254.7.7/", "http://lan.test/", "https://myapp.test:8443/"]) {
      const err = (await check([], url).catch((e: unknown) => e)) as Error;
      expect(err, url).toBeInstanceOf(UnsafeUrlError);
      expect(err.message, url).toContain("PIXELCHECK_ALLOW_HOSTS");
      expect(err.message, url).toContain("in the environment or the project's .env file");
      expect(err.message, url).not.toMatch(/MCP|restart/);
    }
  });
});

describe("the guard proxy with written addresses", () => {
  let servers: http.Server[] = [];
  let scope: NetGuardScope;
  let guard: GuardProxy;

  async function serve(host: string, body: string): Promise<number> {
    const server = http.createServer((_req, res) => res.end(body));
    server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: upgrade\r\n\r\n"));
    await new Promise<void>((resolve) => server.listen(0, host, resolve));
    servers.push(server);
    return (server.address() as net.AddressInfo).port;
  }
  async function start(urls: string[], over: Partial<NetGuardPolicy> = {}): Promise<void> {
    const run = runWithNetGuard(policy(urls, over), () => startScopedGuardProxy());
    scope = run.scope;
    guard = (await run.result)!;
  }
  function get(url: string, headers: http.OutgoingHttpHeaders = {}): Promise<{ status: number; body: string }> {
    const proxy = new URL(guard.proxy.server);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: proxy.hostname,
          port: proxy.port,
          path: url,
          agent: false,
          headers: {
            host: new URL(url).host,
            "proxy-authorization": `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`,
            ...headers,
          },
        },
        (res) => {
          let body = "";
          res.on("data", (d) => (body += d));
          res.on("end", () => resolve({ status: res.statusCode!, body }));
        },
      );
      req.on("error", reject);
      req.end();
    });
  }

  afterEach(async () => {
    if (scope) await closeScope(scope);
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    servers = [];
  });

  it("opens a written plain-http name of this machine without Fetch Metadata, and no other port of it", async () => {
    const port = await serve("127.0.0.1", "app");
    const other = await serve("127.0.0.1", "other");
    await start([`http://myapp.test:${port}/`]);
    expect(await get(`http://myapp.test:${port}/`)).toEqual({ status: 200, body: "app" });
    expect((await get(`http://myapp.test:${other}/`)).status).toBe(403);
    expect((await get(`http://localhost:${other}/`)).status).toBe(403);
    expect(scope.blocked.map((b) => b.target)).toEqual([`http://myapp.test:${other}/`, `http://localhost:${other}/`]);
  });

  it("lets a page at a written name of this machine call another local port, as a page at localhost may", async () => {
    const app = await serve("127.0.0.1", "app");
    const api = await serve("127.0.0.1", "api");
    await start([`http://myapp.test:${app}/`]);
    const origin = `http://myapp.test:${app}`;
    // Nothing has shown yet that the name leads here.
    expect((await get(`http://127.0.0.1:${api}/`, { origin, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })).status).toBe(403);
    expect((await get(`${origin}/`)).status).toBe(200);
    expect((await get(`http://127.0.0.1:${api}/`, { origin, "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" })).body).toBe("api");
    // Over plain http to a name the browser sends no Fetch Metadata.
    expect((await get(`http://myapp.test:${api}/`, { origin })).body).toBe("api");
    expect((await get(`http://other.test:${api}/`, { origin })).body).toBe("api");
  });

  it("still refuses a page from elsewhere, whatever it says in other headers", async () => {
    const app = await serve("127.0.0.1", "app");
    const api = await serve("127.0.0.1", "api");
    await start([`http://myapp.test:${app}/`]);
    await get(`http://myapp.test:${app}/`);
    const claims: http.OutgoingHttpHeaders[] = [
      { origin: "http://site.test" },
      { origin: "http://other.test:1" },
      { origin: "null" },
      { referer: `http://myapp.test:${app}/` },
      {},
    ];
    const statuses = await Promise.all(
      claims.flatMap((headers) => [
        get(`http://myapp.test:${api}/`, headers),
        get(`http://127.0.0.1:${api}/`, { ...headers, "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" }),
      ]),
    );
    expect(statuses.map((s) => s.status)).toEqual(Array(10).fill(403));
  });

  it("does not let a page at a name nobody wrote call this machine under its own name", async () => {
    const app = await serve("127.0.0.1", "app");
    const api = await serve("127.0.0.1", "api");
    await start([`http://localhost:${app}/`]);
    expect((await get(`http://other.test:${api}/`, { origin: `http://other.test:${api}` })).status).toBe(403);
    expect((await get(`http://other.test:${api}/`, { origin: `http://localhost:${app}` })).body).toBe("api");
  });

  it("does not take the Origin of a local page as leave to follow a name that was public earlier", async () => {
    _setLookupKeepForTests(0);
    const app = await serve("127.0.0.1", "app");
    const api = await serve("127.0.0.1", "api");
    await start([`http://localhost:${app}/`]);
    scope.publicNames.add("other.test");
    const res = await get(`http://other.test:${api}/`, { origin: `http://localhost:${app}` });
    expect(res.status).toBe(403);
  });

  it("leaves the MCP server's rules as they are", async () => {
    const app = await serve("127.0.0.1", "app");
    const api = await serve("127.0.0.1", "api");
    const run = runWithNetGuard({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } }, () => startScopedGuardProxy());
    scope = run.scope;
    guard = (await run.result)!;
    expect((await get(`http://myapp.test:${app}/`)).status).toBe(403);
    expect((await get(`http://other.test:${api}/`, { origin: `http://localhost:${app}` })).status).toBe(403);
  });

  it("reaches a server that listens on only one of a name's addresses", async () => {
    const port = await serve("::1", "on v6");
    await start([`http://both.test:${port}/`]);
    expect(await get(`http://both.test:${port}/`)).toEqual({ status: 200, body: "on v6" });
    const status = await new Promise<number>((resolve, reject) => {
      const proxy = new URL(guard.proxy.server);
      const req = http.request({
        host: proxy.hostname,
        port: proxy.port,
        method: "CONNECT",
        path: `both.test:${port}`,
        agent: false,
        headers: { "proxy-authorization": `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}` },
      });
      req.on("connect", (res, socket) => {
        socket.destroy();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(200);
  });
});
