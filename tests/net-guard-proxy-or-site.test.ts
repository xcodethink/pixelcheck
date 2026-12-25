/**
 * When the upstream proxy fetches a page by name, a failure may be the
 * site's, and the reply says so.
 *
 * With PIXELCHECK_UPSTREAM_RESOLVES=1 the guard hands a plain http request
 * to the upstream proxy by name, and the proxy fetches the page. A 407 from
 * the proxy can then be the site's own answer passed on, and a site that
 * stops answering looks the same as a proxy that does; the reply blamed the
 * proxy and told the caller to check that it was running. A name this
 * machine could not look up got the advice to send names to the proxy,
 * which is wrong when the name does not exist. The reasons the guard
 * records are kept as they were; what changes is the advice, and a stall or
 * a closed connection while the proxy fetched the page is marked as such.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { gotoChecked, UpstreamProxyError } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import {
  _setRequestTimeoutForTests,
  BY_NAME_407,
  byNameFailure,
  FETCHED_BY_NAME_FIX,
  startGuardProxy,
  UNRESOLVED_HERE,
  UNRESOLVED_HERE_FIX,
  UPSTREAM_RESOLVES_HINT,
  WHILE_FETCHING,
  whenConnected,
  type FailedRequest,
  type GuardProxy,
} from "../src/core/net-guard/proxy.js";
import { currentNetGuard, failedNotice, runWithNetGuard } from "../src/core/net-guard/scope.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

const CHECK_PROXY = "Check that the proxy is running and reachable from this machine, then retry.";

let g: GuardProxy | undefined;
const servers: http.Server[] = [];

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "public.test") return ["93.184.216.34"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(async () => {
  _setResolverForTests(null);
  _setRequestTimeoutForTests(null);
  await g?.close();
  g = undefined;
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function upstreamServer(handler: http.RequestListener): Promise<URL> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}

function viaProxy(guard: GuardProxy, url: string): Promise<number> {
  const proxy = new URL(guard.proxy.server);
  const auth = `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: proxy.hostname, port: Number(proxy.port), path: url, headers: { host: new URL(url).host, "proxy-authorization": auth }, agent: false },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const entry = (reason: string, over: Partial<FailedRequest> = {}): FailedRequest => ({
  target: "http://public.test/x",
  via: "http://127.0.0.1:3128",
  from: "environment",
  reason,
  ...over,
});

describe("a plain page the upstream fetches by name", () => {
  it("marks a stall while the proxy fetched the page", async () => {
    const up = await upstreamServer(() => {
      // Never answers: the proxy waiting on a site that does not reply.
    });
    _setRequestTimeoutForTests(200);
    g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up, noProxy: [] } }) });
    expect(await viaProxy(g, "http://public.test/x")).toBe(502);
    expect(g.failed.map((f) => f.reason)).toEqual([`did not answer${WHILE_FETCHING}`]);
  });

  it("marks a connection closed while the proxy fetched the page", async () => {
    const up = await upstreamServer((req) => {
      req.socket.destroy();
    });
    g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up, noProxy: [] } }) });
    expect(await viaProxy(g, "http://public.test/x")).toBe(502);
    expect(g.failed.map((f) => f.reason)).toEqual([`closed the connection${WHILE_FETCHING}`]);
  });

  it("does not mark a proxy that is not listening: that is the proxy's own failure", async () => {
    const up = await upstreamServer(() => {});
    const closed = servers.pop()!;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    g = await startGuardProxy({ policy: policy({ upstreamResolves: true, upstream: { http: up, noProxy: [] } }) });
    expect(await viaProxy(g, "http://public.test/x")).toBe(502);
    expect(g.failed.map((f) => f.reason)).toEqual(["refused the connection: nothing is listening there"]);
  });
});

describe("whether a by-name failure may be the site's", () => {
  const err = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

  it("is the proxy's own when the connection to it timed out before it was reached", () => {
    expect(byNameFailure(err("ETIMEDOUT"), false)).toBe("did not answer");
    expect(byNameFailure(err("ECONNRESET"), false)).toBe("closed the connection");
  });

  it("may be the site's once the proxy was reached and was fetching the page", () => {
    expect(byNameFailure(err("ETIMEDOUT"), true)).toBe(`did not answer${WHILE_FETCHING}`);
    expect(byNameFailure(new Error("timed out"), true)).toBe(`did not answer${WHILE_FETCHING}`);
    expect(byNameFailure(err("ECONNRESET"), true)).toBe(`closed the connection${WHILE_FETCHING}`);
  });

  it("is the proxy's own for a refusal, whenever it came", () => {
    expect(byNameFailure(err("ECONNREFUSED"), true)).toBe("refused the connection: nothing is listening there");
  });
});

describe("when the guard has reached the proxy", () => {
  const socket = (state: { connecting: boolean; destroyed: boolean }) => {
    const listeners: Array<[string, () => void]> = [];
    return {
      ...state,
      once(event: string, fn: () => void) {
        listeners.push([event, fn]);
        return this;
      },
      emit(event: string) {
        for (const [e, fn] of listeners) if (e === event) fn();
      },
    };
  };

  it("has reached it on a pooled connection that is already open", () => {
    let reached = false;
    whenConnected(socket({ connecting: false, destroyed: false }) as never, () => (reached = true));
    expect(reached).toBe(true);
  });

  it("reaches it when a new connection connects, not before", () => {
    let reached = false;
    const s = socket({ connecting: true, destroyed: false });
    whenConnected(s as never, () => (reached = true));
    expect(reached).toBe(false);
    s.emit("connect");
    expect(reached).toBe(true);
  });

  it("has not reached it on a connection that already failed", () => {
    let reached = false;
    whenConnected(socket({ connecting: false, destroyed: true }) as never, () => (reached = true));
    expect(reached).toBe(false);
  });
});

describe("the advice in the guard's notice", () => {
  it("says a 407 from a proxy fetching by name may be the site's", () => {
    const text = failedNotice([entry(BY_NAME_407)])!;
    expect(text).toContain(FETCHED_BY_NAME_FIX);
    expect(text).not.toContain(CHECK_PROXY);
  });

  it("says a stall while the proxy fetched the page may be the site's", () => {
    const text = failedNotice([entry(`did not answer${WHILE_FETCHING}`)])!;
    expect(text).toContain(`and it did not answer${WHILE_FETCHING}, so this address was not reached:`);
    expect(text).toContain(FETCHED_BY_NAME_FIX);
    expect(text).not.toContain(CHECK_PROXY);
  });

  it("keeps the advice for a proxy that did not answer a tunnel", () => {
    const text = failedNotice([entry("did not answer", { target: "public.test:443" })])!;
    expect(text).toContain(CHECK_PROXY);
    expect(text).not.toContain(FETCHED_BY_NAME_FIX);
  });

  it("says a name this machine could not look up may not exist, before offering to send names", () => {
    const text = failedNotice([entry(UNRESOLVED_HERE, { target: "intranet.corp:443" })])!;
    expect(text).toContain(UNRESOLVED_HERE_FIX);
    expect(text).toContain("check the spelling");
    expect(text.indexOf("check the spelling")).toBeLessThan(text.indexOf(UPSTREAM_RESOLVES_HINT));
  });
});

describe("the error when the page itself did not open", () => {
  function fakePage(failed: FailedRequest, answer: (url: string) => unknown) {
    const TOP = { frame: "top" };
    const onRequest: Array<(req: unknown) => void> = [];
    return {
      goto: async (url: string) => {
        if (url === "about:blank") return null;
        const req = { url: () => url, isNavigationRequest: () => true, frame: () => TOP, redirectedFrom: () => null };
        for (const fn of onRequest) fn(req);
        currentNetGuard()?.failed.push(failed);
        return answer(url);
      },
      on: (event: string, fn: (x: unknown) => void) => {
        if (event === "request") onRequest.push(fn);
      },
      mainFrame: () => TOP,
    };
  }

  it("says a 407 from a proxy fetching by name may be the site's", async () => {
    const page = fakePage(entry(BY_NAME_407), (url) => ({
      url: () => url,
      headers: () => ({ "x-pixelcheck-failed": "upstream" }),
    }));
    const err = (await runWithNetGuard(policy(), () => gotoChecked(page as never, "http://public.test/x")).result.catch(
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message).toContain(FETCHED_BY_NAME_FIX);
    expect(err.message).not.toContain("is running and reachable from this machine, then retry.");
  });

  it("says a name this machine could not look up may not exist", async () => {
    const page = fakePage(entry(UNRESOLVED_HERE, { target: "intranet.corp:443", via: "http://p:8080" }), () => {
      throw new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://intranet.corp/");
    });
    const err = (await runWithNetGuard(policy(), () => gotoChecked(page as never, "https://intranet.corp/")).result.catch(
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message).toContain(UNRESOLVED_HERE_FIX);
  });
});
