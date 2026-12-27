/**
 * PIXELCHECK_ALLOW_HOSTS and this machine, and the metadata endpoints.
 *
 * - An entry naming a local port (`localhost:8080`) is there so a sign-in
 *   callback can navigate back to a second local port. It used to open that
 *   port to every request from every site; now it lets navigations back in,
 *   and other requests follow the same rules as any local port.
 * - An entry naming a local address (`127.0.0.1:3000`) used to let in any
 *   name that resolves to it, which is how DNS rebinding reaches a local
 *   server. A name now has to be named itself.
 * - GCP's IPv6 metadata address and Tencent Cloud's metadata name were
 *   missing from the metadata list, so PIXELCHECK_ALLOW_PRIVATE opened them.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests, judgeHost } from "../src/core/net-guard/judge.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { classifyHost } from "../src/core/net-guard/host-class.js";
import { assertSafeUrl, UnsafeUrlError } from "../src/core/url-guard.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "rebind.test") return ["127.0.0.1"];
    if (host === "zero.test") return ["0.0.0.0"];
    if (host === "staging.test") return ["10.0.0.5"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(() => {
  _setResolverForTests(null);
});

describe("metadata endpoints", () => {
  it("knows GCP's IPv6 address and Tencent Cloud's name", () => {
    expect(classifyHost("[fd20:ce::254]")).toBe("metadata");
    expect(classifyHost("[fd20:00ce:0:0:0:0:0:0254]")).toBe("metadata");
    expect(classifyHost("metadata.tencentyun.com")).toBe("metadata");
  });

  it("refuses them whatever is allowed", async () => {
    for (const url of ["http://[fd20:ce::254]/computeMetadata/v1/", "http://metadata.tencentyun.com/latest/meta-data/"]) {
      expect(() => assertSafeUrl(url, { allowPrivate: true }), url).toThrow(UnsafeUrlError);
    }
    const p = policy({ allowPrivate: true, allowHosts: [{ host: "[fd20:ce::254]" }, { host: "metadata.tencentyun.com" }] });
    expect((await judgeHost(p, "[fd20:ce::254]", 80)).allow).toBe(false);
    expect((await judgeHost(p, "metadata.tencentyun.com", 80)).allow).toBe(false);
  });
});

describe("an entry naming an address of this machine", () => {
  it("does not let in another name that resolves to it", async () => {
    const p = policy({ allowHosts: [{ host: "127.0.0.1", port: 3000 }] });
    const v = await judgeHost(p, "rebind.test", 3000);
    expect(v.allow).toBe(false);
  });

  it("does not let in a name that resolves to 0.0.0.0, which also reaches this machine", async () => {
    const p = policy({ allowHosts: [{ host: "0.0.0.0", port: 3000 }] });
    expect((await judgeHost(p, "zero.test", 3000)).allow).toBe(false);
    // The address itself, named, does not open either: no entry opens 0.0.0.0.
    expect((await judgeHost(p, "0.0.0.0", 3000)).allow).toBe(false);
  });

  it("still lets in a private address's other names", async () => {
    const p = policy({ allowHosts: [{ host: "10.0.0.5", port: 8080 }] });
    expect((await judgeHost(p, "staging.test", 8080)).allow).toBe(true);
  });

  it("leaves a name that is named, and leads to this machine, to the proxy's rules for this machine", async () => {
    // The judge alone would open it to every page; the proxy lets it in over
    // TLS by its entry (tests/net-guard-local-entries.test.ts).
    const p = policy({ allowHosts: [{ host: "rebind.test", port: 3000 }] });
    expect(await judgeHost(p, "rebind.test", 3000)).toEqual({ allow: false, cls: "loopback", address: "127.0.0.1" });
  });
});

// ── requests through the proxy ─────────────────────────────────────

type FetchMeta = { site?: string; mode?: string; dest?: string; origin?: string };

async function httpTarget(): Promise<{ port: number; paths: string[]; close: () => Promise<void> }> {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(String(req.url));
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: (server.address() as net.AddressInfo).port, paths, close: () => new Promise((r) => server.close(() => r())) };
}

function request(g: GuardProxy, url: string, meta: FetchMeta): Promise<number> {
  const proxy = new URL(g.proxy.server);
  const headers: Record<string, string> = {
    host: new URL(url).host,
    "proxy-authorization": `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`,
  };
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

const FROM_ELSEWHERE = { site: "cross-site", mode: "cors", dest: "empty", origin: "https://public.test" };
const NAVIGATION_FROM_ELSEWHERE = { site: "cross-site", mode: "navigate", dest: "document" };

describe("an entry naming a port of this machine", () => {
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

  it("does not open the port to requests from another site", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: [{ host: "localhost", port: t.port }] }) });
    g.beginChain(`http://localhost:${t.port + 1}/`);
    expect(await request(g, `http://localhost:${t.port}/admin`, FROM_ELSEWHERE)).toBe(403);
    expect(await request(g, `http://127.0.0.1:${t.port}/admin`, FROM_ELSEWHERE)).toBe(403);
    expect(t.paths).toEqual([]);
  });

  it("lets a navigation back in, as a sign-in callback makes, under any spelling of this machine", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: [{ host: "localhost", port: t.port }] }) });
    g.beginChain(`http://localhost:${t.port + 1}/`);
    expect(await request(g, `http://localhost:${t.port}/callback`, NAVIGATION_FROM_ELSEWHERE)).toBe(200);
    expect(await request(g, `http://127.0.0.1:${t.port}/callback`, NAVIGATION_FROM_ELSEWHERE)).toBe(200);
    expect(t.paths).toEqual(["/callback", "/callback"]);
  });

  it("lets a local page's own requests in, as for any local port", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: [{ host: "127.0.0.1", port: t.port }] }) });
    g.beginChain(`http://localhost:${t.port + 1}/`);
    expect(await request(g, `http://127.0.0.1:${t.port}/api`, { site: "same-site", mode: "cors", dest: "empty" })).toBe(200);
    expect(
      await request(g, `http://127.0.0.1:${t.port}/api`, { site: "cross-site", mode: "cors", dest: "empty", origin: "http://localhost:3000" }),
    ).toBe(200);
  });

  it("does not let a navigation into a port that is not named", async () => {
    g = await startGuardProxy({ policy: policy({ allowHosts: [{ host: "localhost", port: t.port + 2 }] }) });
    g.beginChain(`http://localhost:${t.port + 1}/`);
    expect(await request(g, `http://localhost:${t.port}/callback`, NAVIGATION_FROM_ELSEWHERE)).toBe(403);
  });
});
