/**
 * The guard's records of refused and failed requests stay within limits.
 *
 * Every refused or failed request was recorded twice, in the proxy and in
 * the call's scope, with its target in full: for plain http that holds the
 * path the page chose, about 16 KB at most. A page that kept sending such
 * requests grew the server's memory by about 16 KB each, past a gigabyte
 * after some 64,000 of them. The lists now keep their first 50 records,
 * cut each target to 512 characters, and count the rest, and the reply's
 * notices say how many were left out.
 *
 * A navigation finds its own refusal among the records made after it
 * began. Once the lists are full, that refusal is not among the kept ones,
 * and the navigation must still fail instead of reading the guard's 403 as
 * the page. These tests use the real proxy over 127.0.0.1 and IP literals,
 * so no name is looked up.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { gotoChecked, GuardRefusedPageError, UpstreamProxyError } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";
import {
  blockedNotice,
  closeScope,
  failedNotice,
  runWithNetGuard,
  startScopedGuardProxy,
  type NetGuardScope,
} from "../src/core/net-guard/scope.js";

/** The limits in src/core/net-guard/records.ts. */
const KEPT = 50;
const MAX_CHARS = 512;

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

/** An upstream the guard cannot chain: every request for another machine fails at once, without a connection. */
const OTHER_KIND = new URL("https://127.0.0.1:1080");

/** A path as long as a request line allows, distinct for each `i`. */
function longPath(i: number, length = 15_000): string {
  const tag = `/${i}-`;
  return `${tag}${"p".repeat(length - tag.length)}`;
}

let open: GuardProxy | undefined;
const scopes: NetGuardScope[] = [];
afterEach(async () => {
  await open?.close();
  open = undefined;
  await Promise.all(scopes.splice(0).map((s) => closeScope(s)));
});

function auth(g: GuardProxy): string {
  return `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
}

function viaProxy(g: GuardProxy, url: string): Promise<{ status: number; headers: Record<string, string> }> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host, "proxy-authorization": auth(g) },
        agent: false,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers as Record<string, string> }));
      },
    );
    req.setTimeout(5000, () => req.destroy(new Error("no answer within 5 s")));
    req.on("error", reject);
    req.end();
  });
}

function connectVia(g: GuardProxy, hostPort: string): Promise<number> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: hostPort,
      headers: { "proxy-authorization": auth(g) },
      agent: false,
    });
    req.on("connect", (res, socket: net.Socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

/** Send `count` requests through `g`, a few at a time, and return their status codes. */
async function flood(g: GuardProxy, count: number, url: (i: number) => string): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < count; i += 8) {
    const batch = [];
    for (let k = i; k < Math.min(count, i + 8); k++) batch.push(viaProxy(g, url(k)));
    for (const r of await Promise.all(batch)) statuses.push(r.status);
  }
  return statuses;
}

/** Run `fn` in a guard scope with a scoped proxy, as a tool call does. */
async function inScope<T>(p: NetGuardPolicy, fn: (g: GuardProxy) => Promise<T>): Promise<{ scope: NetGuardScope; result: T }> {
  const run = runWithNetGuard(p, async () => fn((await startScopedGuardProxy())!));
  scopes.push(run.scope);
  return { scope: run.scope, result: await run.result };
}

const TOP = { frame: "top" };

/**
 * A page whose goto sends its document request through the guard, the way
 * the browser does, and reports it as Playwright's page events do: answered
 * with the guard's own headers, or failed with the browser's tunnel error.
 */
function guardedPage(
  send: () => Promise<{ url: string; headers?: Record<string, string>; failure?: string; fromServiceWorker?: boolean }>,
) {
  const listeners: Record<string, Array<(x: unknown) => void>> = {};
  const emit = (event: string, x: unknown): void => {
    for (const fn of listeners[event] ?? []) fn(x);
  };
  const goto = async (url: string) => {
    if (url === "about:blank") return null;
    const hop = await send();
    const req = {
      url: () => hop.url,
      isNavigationRequest: () => true,
      frame: () => TOP,
      redirectedFrom: () => (hop.url === url ? null : {}),
      failure: () => (hop.failure ? { errorText: hop.failure } : null),
    };
    emit("request", req);
    if (hop.failure) {
      emit("requestfailed", req);
      throw new Error(`page.goto: ${hop.failure} at ${url}`);
    }
    const res = {
      url: () => hop.url,
      headers: () => hop.headers ?? {},
      fromServiceWorker: () => hop.fromServiceWorker ?? false,
      request: () => req,
    };
    emit("response", res);
    return res;
  };
  const on = (event: string, fn: (x: unknown) => void): void => {
    (listeners[event] ??= []).push(fn);
  };
  return { goto, on, mainFrame: () => TOP } as never;
}

describe("limits on the guard's records", () => {
  it("keeps the first 50 refused requests, cuts each target to 512 characters, and counts the rest", async () => {
    const { scope, result: g } = await inScope(policy(), async (g) => {
      const statuses = await flood(g, KEPT + 10, (i) => `http://10.0.0.5${longPath(i)}`);
      expect(statuses.every((s) => s === 403)).toBe(true);
      return g;
    });
    for (const list of [g.blocked, scope.blocked]) {
      expect(list).toHaveLength(KEPT);
      list.forEach((b, i) => {
        expect(b.target).toHaveLength(MAX_CHARS + 1);
        expect(b.target.startsWith(`http://10.0.0.5/${i}-ppp`)).toBe(true);
        expect(b.target.endsWith("p…")).toBe(true);
        expect(b.cls).toBe("private");
      });
    }
    const notice = blockedNotice(scope.blocked)!;
    expect(notice).toContain("Network guard: the page tried to reach at least one address PixelCheck does not open, and those requests were refused");
    expect(notice).toContain("- http://10.0.0.5 (a private network address)\n- and 10 more requests after the first 50, counted but not listed.");
    expect(notice.length).toBeLessThan(2000);
  });

  it("keeps the first 50 requests the upstream proxy could not carry, cut the same way, and counts the rest", async () => {
    const { scope, result: g } = await inScope(policy({ upstream: { http: OTHER_KIND, noProxy: [] } }), async (g) => {
      const statuses = await flood(g, KEPT + 5, (i) => `http://203.0.113.10${longPath(i)}`);
      expect(statuses.every((s) => s === 502)).toBe(true);
      return g;
    });
    for (const list of [g.failed, scope.failed]) {
      expect(list).toHaveLength(KEPT);
      for (const f of list) {
        expect(f.target).toHaveLength(MAX_CHARS + 1);
        expect(f.target.endsWith("…")).toBe(true);
        expect(f.via).toBe("https://127.0.0.1:1080");
      }
    }
    const notice = failedNotice(scope.failed)!;
    expect(notice).toContain("- http://203.0.113.10\n");
    expect(notice.endsWith("\nNetwork guard: 5 more requests after the first 50 did not get through the proxy; they are counted but not listed.")).toBe(true);
  });

  it("keeps a target of 512 characters whole and cuts one of 513", async () => {
    const origin = "http://10.0.0.5";
    const at = (n: number): string => `${origin}/${"q".repeat(n - origin.length - 1)}`;
    open = await startGuardProxy({ policy: policy() });
    await viaProxy(open, at(MAX_CHARS));
    await viaProxy(open, at(MAX_CHARS + 1));
    expect(open.blocked.map((b) => b.target)).toEqual([at(MAX_CHARS), `${at(MAX_CHARS + 1).slice(0, MAX_CHARS)}…`]);
  });
});

describe("a navigation after the lists are full", () => {
  it.each([
    ["with room in the list", 0],
    ["after the list is full", KEPT + 10],
  ])("fails for a plain http document the guard refused, %s", async (_label, before) => {
    const { result: err } = await inScope(policy(), async (g) => {
      await flood(g, before, (i) => `http://10.0.0.5${longPath(i, 2000)}`);
      const page = guardedPage(async () => {
        const res = await viaProxy(g, "http://10.0.0.1/top");
        return { url: "http://10.0.0.1/top", headers: res.headers };
      });
      return gotoChecked(page, "http://10.0.0.1/top").catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect((err as Error).message).toContain("refused http://10.0.0.1 (a private network address)");
  });

  it.each([
    ["with room in the list", 0],
    ["after the list is full", KEPT + 10],
  ])("fails for an https document whose tunnel the guard refused, %s", async (_label, before) => {
    const { result: err } = await inScope(policy(), async (g) => {
      await flood(g, before, (i) => `http://10.0.0.5${longPath(i, 2000)}`);
      const page = guardedPage(async () => {
        expect(await connectVia(g, "10.0.0.1:443")).toBe(403);
        return { url: "https://10.0.0.1/", failure: "net::ERR_TUNNEL_CONNECTION_FAILED" };
      });
      return gotoChecked(page, "https://10.0.0.1/").catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect((err as Error).message).toContain("refused 10.0.0.1:443 (a private network address)");
  });

  it.each([
    ["with room in the list", 0],
    ["after the list is full", KEPT + 10],
  ])("fails for a document the upstream proxy could not carry, %s", async (_label, before) => {
    const { result: err } = await inScope(policy({ upstream: { http: OTHER_KIND, noProxy: [] } }), async (g) => {
      await flood(g, before, (i) => `http://203.0.113.10${longPath(i, 2000)}`);
      const page = guardedPage(async () => {
        const res = await viaProxy(g, "http://203.0.113.20/top");
        return { url: "http://203.0.113.20/top", headers: res.headers };
      });
      return gotoChecked(page, "http://203.0.113.20/top").catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect((err as Error).message).toContain("the proxy https://127.0.0.1:1080 is neither an http:// nor a socks5:// proxy");
  });

  it("does not count a refusal made before the navigation, among the counted ones either", async () => {
    const forged = { "x-pixelcheck-blocked": "private" };
    const { result } = await inScope(policy(), async (g) => {
      // The same address is refused while the list is full, before the navigation begins.
      await flood(g, KEPT + 10, (i) => (i === KEPT + 5 ? "http://10.0.0.1/top" : `http://10.0.0.5${longPath(i, 2000)}`));
      // A document that carries the guard's header without the guard refusing it now.
      const page = guardedPage(async () => ({ url: "http://10.0.0.1/top", headers: forged }));
      return gotoChecked(page, "http://10.0.0.1/top");
    });
    expect((result as { headers: () => Record<string, string> }).headers()).toBe(forged);
  });
});

describe("while the lists have room", () => {
  it("keeps every record as before, and the notice reads as before", async () => {
    const { scope, result: g } = await inScope(policy(), async (g) => {
      await flood(g, KEPT, (i) => `http://10.0.0.${1 + (i % 3)}/img/${i}.png`);
      return g;
    });
    const expected = Array.from({ length: KEPT }, (_, i) => ({
      target: `http://10.0.0.${1 + (i % 3)}/img/${i}.png`,
      cls: "private",
      address: `10.0.0.${1 + (i % 3)}`,
    }));
    expect(g.blocked).toEqual(expected);
    expect(scope.blocked).toEqual(expected);
    const notice = blockedNotice(scope.blocked)!;
    // A plain array is what the notice was given before.
    expect(notice).toBe(blockedNotice([...scope.blocked]));
    expect(notice.startsWith("Network guard: the page tried to reach 3 addresses PixelCheck does not open, and those requests were refused, ")).toBe(true);
    expect(notice).not.toContain("counted but not listed");
  });

  it("reads one refused request and one failed request as before", async () => {
    const blocked = await inScope(policy(), async (g) => {
      await viaProxy(g, "http://10.0.0.5/admin?token=x");
      return g;
    });
    const entry = { target: "http://10.0.0.5/admin", cls: "private", address: "10.0.0.5" } as const;
    expect(blocked.scope.blocked).toEqual([entry]);
    expect(blockedNotice(blocked.scope.blocked)).toBe(blockedNotice([entry]));
    expect(blockedNotice(blocked.scope.blocked)).toContain("the page tried to reach an address PixelCheck does not open, and that request was refused");

    const failed = await inScope(policy({ upstream: { http: OTHER_KIND, noProxy: [] } }), async (g) => {
      await viaProxy(g, "http://203.0.113.10/a");
      return g;
    });
    expect(failed.scope.failed).toHaveLength(1);
    expect(failedNotice(failed.scope.failed)).toBe(failedNotice([...failed.scope.failed]));
    expect(failedNotice(failed.scope.failed)).not.toContain("counted but not listed");
  });
});

describe("a navigation whose record a flood pushed out", () => {
  /** More than the 1,000 recent targets a navigation can find its record among. */
  const PAST_FINDABLE = 1001;

  it("still fails when the guard refused it and then 1,001 other targets", async () => {
    const { result: err } = await inScope(policy(), async (g) => {
      // The list is full, so the navigation's record is not among the kept ones.
      await flood(g, KEPT, (i) => `http://10.0.0.6/${i}`);
      const page = guardedPage(async () => {
        const res = await viaProxy(g, "http://10.0.0.1/top");
        // Refused before the browser reports the navigation's answer.
        await flood(g, PAST_FINDABLE, (i) => `http://10.0.0.5/${i}`);
        return { url: "http://10.0.0.1/top", headers: res.headers };
      });
      return gotoChecked(page, "http://10.0.0.1/top").catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect((err as Error).message).toContain("refused http://10.0.0.1 (a private network address)");
  }, 60_000);

  it("still fails when the upstream proxy could not carry it, and then 1,001 others", async () => {
    const { result: err } = await inScope(policy({ upstream: { http: OTHER_KIND, noProxy: [] } }), async (g) => {
      await flood(g, KEPT, (i) => `http://203.0.113.11/${i}`);
      const page = guardedPage(async () => {
        const res = await viaProxy(g, "http://203.0.113.20/top");
        await flood(g, PAST_FINDABLE, (i) => `http://203.0.113.10/${i}`);
        return { url: "http://203.0.113.20/top", headers: res.headers };
      });
      return gotoChecked(page, "http://203.0.113.20/top").catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect((err as Error).message).toContain("the proxy https://127.0.0.1:1080 did not carry it.");
  }, 60_000);

  it("does not take the header alone for a refusal while no record was let go of", async () => {
    const { result } = await inScope(policy(), async (g) => {
      await flood(g, KEPT + 10, (i) => `http://10.0.0.5/${i}`);
      const page = guardedPage(async () => ({
        url: "http://10.0.0.1/top",
        headers: { "x-pixelcheck-blocked": "private" },
      }));
      return gotoChecked(page, "http://10.0.0.1/top").then(
        () => "opened",
        (e: unknown) => e,
      );
    });
    expect(result).toBe("opened");
  }, 60_000);

  it("still fails when the guard refused its https tunnel and then 1,001 other targets", async () => {
    const { result: err } = await inScope(policy(), async (g) => {
      await flood(g, KEPT, (i) => `http://10.0.0.6/${i}`);
      const page = guardedPage(async () => {
        expect(await connectVia(g, "10.0.0.1:443")).toBe(403);
        // Refused before the browser reports the tunnel error.
        await flood(g, PAST_FINDABLE, (i) => `http://10.0.0.5/${i}`);
        return { url: "https://10.0.0.1/", failure: "net::ERR_TUNNEL_CONNECTION_FAILED" };
      });
      return gotoChecked(page, "https://10.0.0.1/").catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect((err as Error).message).toContain("refused 10.0.0.1:443, or its proxy could not carry it");
  }, 60_000);

  it("does not take the browser's tunnel error alone for a refusal while no record was let go of", async () => {
    const { result: err } = await inScope(policy(), async (g) => {
      await flood(g, KEPT + 10, (i) => `http://10.0.0.5/${i}`);
      const page = guardedPage(async () => ({ url: "https://example.test/", failure: "net::ERR_TUNNEL_CONNECTION_FAILED" }));
      return gotoChecked(page, "https://example.test/").catch((e: unknown) => e);
    });
    expect(err).not.toBeInstanceOf(GuardRefusedPageError);
    expect((err as Error).message).toContain("net::ERR_TUNNEL_CONNECTION_FAILED");
  }, 60_000);

  it("still fails when a service worker passed the guard's answer on", async () => {
    // A service worker that calls fetch() for the navigation hands the page
    // the guard's own answer; once the record is pushed out, the header is
    // what is left of the refusal.
    const { result: err } = await inScope(policy(), async (g) => {
      await flood(g, KEPT, (i) => `http://10.0.0.6/${i}`);
      const page = guardedPage(async () => {
        const res = await viaProxy(g, "http://10.0.0.1/top");
        await flood(g, PAST_FINDABLE, (i) => `http://10.0.0.5/${i}`);
        return { url: "http://10.0.0.1/top", headers: res.headers, fromServiceWorker: true };
      });
      return gotoChecked(page, "http://10.0.0.1/top").catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(GuardRefusedPageError);
  }, 60_000);
});

describe("the notice's advice for requests counted but not kept", () => {
  it("covers a link-local address refused after the list was full", async () => {
    const { scope } = await inScope(policy(), async (g) => {
      await flood(g, KEPT, (i) => `http://10.0.0.5/${i}`);
      expect((await viaProxy(g, "http://169.254.1.1/")).status).toBe(403);
      return g;
    });
    expect(scope.blocked.every((b) => b.cls === "private")).toBe(true);
    expect(blockedNotice(scope.blocked)).toContain("A link-local address opens only when PIXELCHECK_ALLOW_HOSTS names the address itself");
  });
});
