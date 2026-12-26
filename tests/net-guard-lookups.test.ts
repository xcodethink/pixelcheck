/**
 * Name lookups by the network guard: one that never ends fails the request
 * after five seconds, many requests to one host ask once, and a name whose
 * public address is kept cannot move to a private one meanwhile.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests, judgeHost } from "../src/core/net-guard/judge.js";
import { HostLookups, KEEP_MS } from "../src/core/net-guard/lookups.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { _setDialForTests, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { closeScope, runWithNetGuard, startScopedGuardProxy } from "../src/core/net-guard/scope.js";
import { assertSafeUrlResolved } from "../src/core/url-guard.js";

const PUBLIC = "203.0.113.5";
const PRIVATE = "10.0.0.5";
const NAME = "shop.test";
const POLICY: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };

let asked: string[];
let answer: () => Promise<string[]>;
let dialed: string[];

beforeEach(() => {
  asked = [];
  dialed = [];
  answer = async () => [PUBLIC];
  _setResolverForTests((host) => {
    asked.push(host);
    return answer();
  });
  _setDialForTests((address) => {
    dialed.push(address);
    return "127.0.0.1";
  });
});
afterEach(() => {
  vi.useRealTimers();
  _setResolverForTests(null);
  _setDialForTests(null);
});

async function guard(): Promise<GuardProxy> {
  const g = await startScopedGuardProxy();
  if (!g) throw new Error("no guard scope");
  return g;
}

function get(g: GuardProxy, url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  const proxy = new URL(g.proxy.server);
  const login = Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64");
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: proxy.hostname, port: Number(proxy.port), path: url, headers: { host: new URL(url).host, "proxy-authorization": `Basic ${login}` }, agent: false },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("many requests to one host", () => {
  it("a hundred requests in a call ask once, the check of the tool's URL included", async () => {
    const server = http.createServer((_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const { port } = server.address() as net.AddressInfo;
    const { scope, result } = runWithNetGuard(POLICY, async () => {
      const base = `http://${NAME}:${port}`;
      await assertSafeUrlResolved(`${base}/`);
      const g = await guard();
      const first = await Promise.all(Array.from({ length: 50 }, (_, i) => get(g, `${base}/${i}`)));
      const second = await Promise.all(Array.from({ length: 50 }, (_, i) => get(g, `${base}/again-${i}`)));
      return [...first, ...second].map((r) => r.status);
    });
    try {
      expect(await result).toEqual(Array(100).fill(200));
      expect(asked).toEqual([NAME]);
    } finally {
      await closeScope(scope);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("another call asks again", async () => {
    await judgeHost(POLICY, NAME, 80, undefined, new HostLookups());
    await judgeHost(POLICY, NAME, 80, undefined, new HostLookups());
    expect(asked).toHaveLength(2);
  });

  it("asks again after 30 seconds, and refuses the private address it finds then", async () => {
    vi.useFakeTimers();
    const lookups = new HostLookups();
    const judge = () => judgeHost(POLICY, NAME, 80, undefined, lookups);
    await judge();
    answer = async () => [PRIVATE];
    vi.advanceTimersByTime(KEEP_MS - 1);
    expect(await judge()).toEqual({ allow: true, address: PUBLIC });
    expect(asked).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(await judge()).toEqual({ allow: false, cls: "private", address: PRIVATE });
    expect(asked).toHaveLength(2);
  });
});

describe("what is not kept", () => {
  it.each([
    ["a private address the settings allow", { ...POLICY, allowPrivate: true }, async () => [PRIVATE]],
    ["a refused address", POLICY, async () => [PRIVATE]],
    ["a failed lookup", POLICY, () => Promise.reject(new Error("ENOTFOUND"))],
    ["an empty answer", POLICY, async () => []],
  ] as Array<[string, NetGuardPolicy, () => Promise<string[]>]>)("%s", async (_what, policy, gives) => {
    answer = gives;
    const lookups = new HostLookups();
    await judgeHost(policy, NAME, 80, undefined, lookups);
    await judgeHost(policy, NAME, 80, undefined, lookups);
    expect(asked).toHaveLength(2);
  });
});

describe("a lookup that never ends", () => {
  beforeEach(() => {
    answer = () => new Promise(() => undefined);
  });

  it("counts as a name that did not resolve after 5 seconds, and a later request does not wait again", async () => {
    vi.useFakeTimers();
    const lookups = new HostLookups();
    let first: unknown;
    void judgeHost(POLICY, NAME, 80, undefined, lookups).then((v) => (first = v));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(first).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toEqual({ allow: true });

    let second: unknown;
    void judgeHost(POLICY, NAME, 80, undefined, lookups).then((v) => (second = v));
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toEqual({ allow: true });
    expect(asked).toHaveLength(1);
  });

  it("fails a tool's page after 5 seconds in all: the URL check and the request share the wait", { timeout: 20_000 }, async () => {
    const started = Date.now();
    const { scope, result } = runWithNetGuard(POLICY, async () => {
      await assertSafeUrlResolved(`http://${NAME}/`);
      return get(await guard(), `http://${NAME}/`);
    });
    try {
      const answered = await result;
      expect(answered.status).toBe(502);
      expect(answered.headers["x-pixelcheck-unresolved"]).toBe("1");
      expect(dialed).toEqual([]);
      const took = Date.now() - started;
      expect(took).toBeGreaterThan(4_900);
      expect(took).toBeLessThan(6_500);
    } finally {
      await closeScope(scope);
    }
  });
});
