/**
 * Two ways the network guard used to look fine while it was not.
 *
 * A proxy variable whose value is not an address (`http://proxy:99999`, two
 * addresses joined by a comma) used to be skipped: the guard fell back to
 * ALL_PROXY or went direct, around the proxy the user meant to set. Now the
 * variable stands in for the proxy, the guard refuses what it covers, and
 * the error names the variable.
 *
 * A plain http page whose name did not resolve used to come back as the
 * guard's own 502 text, which the tools read as the page. Now the guard
 * marks that answer, and the navigation fails and says the name did not
 * resolve. A site cannot send the mark itself: the guard drops it from
 * site answers, and over https the navigation does not read it.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { gotoChecked, throwIfGuardRefused, UnresolvedHostError, UpstreamProxyError } from "../src/core/net-guard/navigation.js";
import { UNREADABLE_PROXY_SCHEME, upstreamFromEnv, type NetGuardPolicy } from "../src/core/net-guard/policy.js";
import {
  _setDialForTests,
  startGuardProxy,
  UNREADABLE_UPSTREAM,
  UNREADABLE_UPSTREAM_FIX,
  UNRESOLVED_HEADER,
  type FailedRequest,
  type GuardProxy,
} from "../src/core/net-guard/proxy.js";
import { currentNetGuard, failedNotice, runWithNetGuard } from "../src/core/net-guard/scope.js";

const PUBLIC = "93.184.216.34";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

// Written out, so a red run against older code fails on behaviour, not on a missing export.
const SCHEME = "pixelcheck-unreadable:";
const MARK = "x-pixelcheck-unresolved";
const unreadable = (name: string): URL => new URL(`${SCHEME}${name}`);

let g: GuardProxy | undefined;
const servers: net.Server[] = [];
let dialed: string[] = [];

beforeEach(() => {
  dialed = [];
  _setResolverForTests(async (host) => {
    if (host === "public.test") return [PUBLIC];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  await g?.close();
  g = undefined;
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** Record every direct connection the guard makes, and send it to `to` (a local server) or nowhere. */
function recordDials(to?: string): void {
  _setDialForTests((address) => {
    dialed.push(address);
    return to ?? "192.0.2.1";
  });
}

function authHeader(guard: GuardProxy): string {
  return `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
}

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };

function viaProxy(guard: GuardProxy, url: string): Promise<Reply> {
  const proxy = new URL(guard.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host, "proxy-authorization": authHeader(guard) },
        agent: false,
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error("no answer within 5 s")));
    req.on("error", reject);
    req.end();
  });
}

function connectVia(guard: GuardProxy, hostPort: string): Promise<{ status: number; head: string }> {
  const proxy = new URL(guard.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: hostPort,
      headers: { "proxy-authorization": authHeader(guard) },
      agent: false,
    });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, head: JSON.stringify(res.headers) });
    });
    req.on("response", (res) => resolve({ status: res.statusCode ?? 0, head: JSON.stringify(res.headers) }));
    req.on("error", reject);
    req.end();
  });
}

async function localSite(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
}

describe("a proxy variable that holds no address", () => {
  it("stands in for the proxy, named as it was set, instead of being skipped", () => {
    const up = upstreamFromEnv({ HTTPS_PROXY: "http://proxy:99999", HTTP_PROXY: "http://a:1,http://b:2" });
    expect(up.https?.protocol).toBe(SCHEME);
    expect(up.https?.pathname).toBe("HTTPS_PROXY");
    expect(up.http?.pathname).toBe("HTTP_PROXY");
    const lower = upstreamFromEnv({ https_proxy: "proxy example" });
    expect(lower.https?.pathname).toBe("https_proxy");
  });

  it("does not fall back to ALL_PROXY when the variable before it holds no address", () => {
    const up = upstreamFromEnv({ HTTPS_PROXY: "http://proxy:99999", ALL_PROXY: "http://good.example:8080" });
    expect(up.https?.protocol).toBe(SCHEME);
    expect(up.https?.pathname).toBe("HTTPS_PROXY");
    // HTTP_PROXY is not set, so plain http still takes ALL_PROXY.
    expect(up.http?.href).toBe("http://good.example:8080/");
  });

  it("still treats an empty variable as not set", () => {
    const up = upstreamFromEnv({ HTTPS_PROXY: "  ", ALL_PROXY: "http://good.example:8080" });
    expect(up.https?.href).toBe("http://good.example:8080/");
    expect(upstreamFromEnv({ HTTPS_PROXY: "" }).https).toBeUndefined();
  });

  it("refuses a plain request it covers, names the variable, and connects to nothing", async () => {
    recordDials();
    const failed: FailedRequest[] = [];
    g = await startGuardProxy({
      policy: policy({ upstream: { http: unreadable("HTTP_PROXY"), noProxy: [] } }),
      onFail: (f) => failed.push(f),
    });
    const r = await viaProxy(g, "http://public.test/x");
    expect(r.status).toBe(502);
    expect(r.headers["x-pixelcheck-failed"]).toBe("upstream");
    expect(r.body).toBe(`PixelCheck could not reach public.test: the proxy in HTTP_PROXY ${UNREADABLE_UPSTREAM}.`);
    expect(failed).toEqual([{ target: "http://public.test/x", via: "in HTTP_PROXY", from: "environment", reason: UNREADABLE_UPSTREAM }]);
    expect(dialed).toEqual([]);
  });

  it("refuses a tunnel it covers and connects to nothing", async () => {
    recordDials();
    const failed: FailedRequest[] = [];
    g = await startGuardProxy({
      policy: policy({ upstream: { https: unreadable("HTTPS_PROXY"), noProxy: [] } }),
      onFail: (f) => failed.push(f),
    });
    const t = await connectVia(g, "public.test:443");
    expect(t.status).toBe(502);
    expect(failed).toEqual([{ target: "public.test:443", via: "in HTTPS_PROXY", from: "environment", reason: UNREADABLE_UPSTREAM }]);
    expect(dialed).toEqual([]);
  });

  it("still goes direct for a host named in NO_PROXY", async () => {
    const port = await localSite((_req, res) => res.end("direct"));
    recordDials("127.0.0.1");
    g = await startGuardProxy({
      policy: policy({ upstream: { http: unreadable("HTTP_PROXY"), noProxy: ["public.test"] } }),
    });
    const r = await viaProxy(g, `http://public.test:${port}/x`);
    expect(r.body).toBe("direct");
    expect(dialed).toEqual([PUBLIC]);
  });

  it("tells the caller which variable to mend, in the notice and in the navigation's error", async () => {
    const entry: FailedRequest = { target: "public.test:443", via: "in HTTPS_PROXY", from: "environment", reason: UNREADABLE_UPSTREAM };
    const notice = failedNotice([entry]) ?? "";
    // Written out, so the test does not lean on the constants it checks.
    const fix = "Set it to an http:// or socks5:// proxy, such as http://proxy.example:8080, or leave it empty";
    expect(UNREADABLE_UPSTREAM_FIX.startsWith(fix)).toBe(true);
    expect(notice).toContain("through the proxy in HTTPS_PROXY");
    expect(notice).toContain("is set to something that is not a proxy address");
    expect(notice).toContain(fix);

    const TOP = { frame: "top" };
    const onRequest: Array<(req: unknown) => void> = [];
    const page = {
      goto: async (url: string) => {
        if (url === "about:blank") return null;
        const req = { url: () => url, isNavigationRequest: () => true, frame: () => TOP, redirectedFrom: () => null };
        for (const fn of onRequest) fn(req);
        currentNetGuard()?.failed.push(entry);
        throw new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://public.test/");
      },
      on: (event: string, fn: (x: unknown) => void) => {
        if (event === "request") onRequest.push(fn);
      },
      mainFrame: () => TOP,
    };
    const err = (await runWithNetGuard(policy(), () => gotoChecked(page as never, "https://public.test/")).result.catch(
      (e: unknown) => e,
    )) as Error;
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message.split("\n")[0]).toBe(`Could not open https://public.test/: the proxy in HTTPS_PROXY ${UNREADABLE_UPSTREAM}.`);
    expect(err.message).toContain("the proxy in HTTPS_PROXY is set to something that is not a proxy address");
    expect(err.message).toContain(fix);
  });
});

describe("a plain http name that did not resolve", () => {
  it("is answered 502 with the guard's mark", async () => {
    expect(UNRESOLVED_HEADER).toBe(MARK);
    expect(UNREADABLE_PROXY_SCHEME).toBe(SCHEME);
    g = await startGuardProxy({ policy: policy() });
    const r = await viaProxy(g, "http://nowhere.test/x");
    expect(r.status).toBe(502);
    expect(r.headers[MARK]).toBe("1");
  });

  it("drops the mark from a site's own answer", async () => {
    const port = await localSite((_req, res) => res.writeHead(200, { [MARK]: "1", "x-kept": "yes" }).end("page"));
    recordDials("127.0.0.1");
    g = await startGuardProxy({ policy: policy() });
    const r = await viaProxy(g, `http://public.test:${port}/`);
    expect(r.body).toBe("page");
    expect(r.headers["x-kept"]).toBe("yes");
    expect(r.headers[MARK]).toBeUndefined();
  });
});

describe("gotoChecked and a name that did not resolve", () => {
  const TOP = { frame: "top" };

  /** A page whose top-level request is answered with `answer` (url and headers), reported as Playwright reports it. */
  function fakePage(answer: { url: string; headers: Record<string, string> }, opts: { redirected?: boolean; afterLoad?: boolean } = {}) {
    const visited: string[] = [];
    const listeners: Record<string, Array<(x: unknown) => void>> = {};
    const emit = (event: string, x: unknown): void => {
      for (const fn of listeners[event] ?? []) fn(x);
    };
    const play = (): void => {
      const req = {
        url: () => answer.url,
        isNavigationRequest: () => true,
        frame: () => TOP,
        redirectedFrom: () => (opts.redirected ? {} : null),
        failure: () => null,
      };
      emit("request", req);
      emit("response", { url: () => answer.url, headers: () => answer.headers, request: () => req });
    };
    const res = { url: () => answer.url, headers: () => answer.headers };
    const page = {
      goto: async (url: string) => {
        visited.push(url);
        if (url === "about:blank") return null;
        if (!opts.afterLoad) {
          play();
          return res;
        }
        return { url: () => url, headers: () => ({}) };
      },
      on: (event: string, fn: (x: unknown) => void) => {
        (listeners[event] ??= []).push(fn);
      },
      mainFrame: () => TOP,
    };
    return { page: page as never, visited, settle: play };
  }

  it("fails and says the name did not resolve, then leaves the page", async () => {
    const { page, visited } = fakePage({ url: "http://nowhere.test/", headers: { [MARK]: "1" } });
    const err = (await runWithNetGuard(policy(), () => gotoChecked(page, "http://nowhere.test/")).result.catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UnresolvedHostError);
    expect(err.message).toBe(
      "Could not open http://nowhere.test/: nowhere.test did not resolve to an address, so there is no page to read. " +
        "Check the spelling, or retry if DNS was down.",
    );
    expect(visited).toEqual(["http://nowhere.test/", "about:blank"]);
  });

  it("says when the page redirected to the name", async () => {
    const { page } = fakePage({ url: "http://nowhere.test:8080/b", headers: { [MARK]: "1" } }, { redirected: true });
    const err = (await runWithNetGuard(policy(), () => gotoChecked(page, "http://public.test/a")).result.catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UnresolvedHostError);
    const [head, detail] = err.message.split("\n");
    expect(head).toContain("Could not open http://public.test/a: nowhere.test did not resolve");
    expect(detail).toBe("Detail: The page redirected to nowhere.test:8080.");
  });

  it("fails when the page sent the browser there after it loaded", async () => {
    const { page, settle } = fakePage({ url: "http://nowhere.test/", headers: { [MARK]: "1" } }, { afterLoad: true });
    const err = (await runWithNetGuard(policy(), async () => {
      await gotoChecked(page, "http://public.test/");
      settle();
      await throwIfGuardRefused(page);
    }).result.catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(UnresolvedHostError);
    expect(err.message.split("\n")[1]).toBe("Detail: The page sent the browser to nowhere.test.");
  });

  it("ignores the mark over https, where the site writes every header", async () => {
    const { page } = fakePage({ url: "https://public.test/", headers: { [MARK]: "1" } });
    const res = await runWithNetGuard(policy(), () => gotoChecked(page, "https://public.test/")).result;
    expect(res?.url()).toBe("https://public.test/");
  });

  it("leaves a plain page without the mark alone", async () => {
    const { page } = fakePage({ url: "http://public.test/", headers: {} });
    const res = await runWithNetGuard(policy(), () => gotoChecked(page, "http://public.test/")).result;
    expect(res?.url()).toBe("http://public.test/");
  });
});
