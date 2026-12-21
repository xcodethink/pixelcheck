/**
 * A plain http site that does not answer fails the navigation.
 *
 * Inside an MCP tool call, pages load through the network guard. When the
 * guard could not connect to a site it allowed (nothing listening, the
 * connection closed, no answer in time), it answered the browser with an
 * empty 502 of its own. The browser took that for the page: the call said
 * `status: ok` with an empty page, where without the guard the browser
 * reports the connection error. The same happened with the guard's 502
 * for an answer it could not pass on. The guard now marks these 502s with
 * a header, drops a site's own copy of it, and the navigation fails on it
 * with the reason.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { gotoChecked, NoAnswerError, throwIfGuardRefused } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import {
  _setDialForTests,
  _setRequestTimeoutForTests,
  NO_ANSWER_HEADER,
  startGuardProxy,
  type GuardProxy,
} from "../src/core/net-guard/proxy.js";
import { runWithNetGuard } from "../src/core/net-guard/scope.js";

/** A public test address the guard opens; connections to it go to the local test servers. */
const SITE = "203.0.113.10";

const policy: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };

let g: GuardProxy | undefined;
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();

beforeEach(() => {
  _setResolverForTests(async (host) => {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
  _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
});
afterEach(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  _setRequestTimeoutForTests(null);
  await g?.close();
  g = undefined;
  for (const sock of sockets) sock.destroy();
  sockets.clear();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function viaProxy(guard: GuardProxy, url: string, init: { method?: string; body?: string } = {}): Promise<Answer> {
  const proxy = new URL(guard.proxy.server);
  const auth = `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        method: init.method ?? "GET",
        headers: { host: new URL(url).host, "proxy-authorization": auth },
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
    req.end(init.body);
  });
}

/** A server on 127.0.0.1 that does `onSocket` with each connection. */
async function server(onSocket: (sock: net.Socket) => void): Promise<number> {
  const s = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => sock.destroy());
    onSocket(sock);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return (s.address() as net.AddressInfo).port;
}

describe("the guard's 502 for a site that did not answer", () => {
  it("says the site closed the connection", async () => {
    const port = await server((sock) => sock.destroy());
    g = await startGuardProxy({ policy });
    const r = await viaProxy(g, `http://${SITE}:${port}/x`);
    expect(r.status).toBe(502);
    expect(r.headers[NO_ANSWER_HEADER]).toBe("closed the connection");
    expect(r.body).toBe(`PixelCheck could not get an answer from ${SITE}:${port}: it closed the connection.`);
  });

  it("says the site did not answer in time", async () => {
    const port = await server(() => {});
    _setRequestTimeoutForTests(200);
    g = await startGuardProxy({ policy });
    const r = await viaProxy(g, `http://${SITE}:${port}/x`);
    expect(r.status).toBe(502);
    expect(r.headers[NO_ANSWER_HEADER]).toBe("did not answer");
  });

  it("marks its 502 for a status line it cannot pass on", async () => {
    const port = await server((sock) => sock.once("data", () => sock.end("HTTP/1.1 000 X\r\nContent-Length: 2\r\n\r\nhi")));
    g = await startGuardProxy({ policy });
    const r = await viaProxy(g, `http://${SITE}:${port}/x`);
    expect(r.status).toBe(502);
    expect(r.headers[NO_ANSWER_HEADER]).toBe("answered with a status line that is not valid HTTP");
  });

  it("drops a site's own copy of the header", async () => {
    const port = await server((sock) =>
      sock.once("data", () => sock.end(`HTTP/1.1 502 Bad Gateway\r\n${NO_ANSWER_HEADER}: forged\r\nContent-Length: 2\r\n\r\nhi`)),
    );
    g = await startGuardProxy({ policy });
    const r = await viaProxy(g, `http://${SITE}:${port}/x`);
    expect(r.status).toBe(502);
    expect(r.headers[NO_ANSWER_HEADER]).toBeUndefined();
    expect(r.body).toBe("hi");
  });
});

/** A page whose goto answers with `headers` at `url`, reporting it as the top-level response. */
function pageAnswering(url: string, headers: Record<string, string>, afterLoad?: { url: string; headers: Record<string, string> }) {
  const visited: string[] = [];
  const listeners: Record<string, Array<(x: unknown) => void>> = {};
  const TOP = {};
  const respond = (at: string, h: Record<string, string>, redirected = false) => {
    const req = {
      url: () => at,
      isNavigationRequest: () => true,
      frame: () => TOP,
      redirectedFrom: () => (redirected ? {} : null),
    };
    const res = { url: () => at, headers: () => h, request: () => req };
    for (const fn of listeners.request ?? []) fn(req);
    for (const fn of listeners.response ?? []) fn(res);
    return res;
  };
  const page = {
    goto: vi.fn(async (to: string) => {
      visited.push(to);
      if (to === "about:blank") return null;
      return respond(url, headers);
    }),
    on: (event: string, fn: (x: unknown) => void) => {
      (listeners[event] ??= []).push(fn);
    },
    mainFrame: () => TOP,
  };
  return { page: page as never, visited, settle: () => afterLoad && respond(afterLoad.url, afterLoad.headers) };
}

async function inScope<T>(fn: () => Promise<T>): Promise<T> {
  return runWithNetGuard(policy, fn).result;
}

describe("a navigation the site did not answer", () => {
  it("fails with the reason, and leaves the page", async () => {
    const { page, visited } = pageAnswering("http://127.0.0.1:3000/", {
      [NO_ANSWER_HEADER]: "refused the connection: nothing is listening there",
    });
    const err = (await inScope(() => gotoChecked(page, "http://127.0.0.1:3000/")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(NoAnswerError);
    expect(err.message).toBe(
      "Could not open http://127.0.0.1:3000/: 127.0.0.1:3000 refused the connection: nothing is listening there, " +
        "so there is no page to read. Check that the site is running, then retry.",
    );
    expect(visited).toEqual(["http://127.0.0.1:3000/", "about:blank"]);
  });

  it("says where the page sent the browser when it was not the URL asked for", async () => {
    const { page, settle } = pageAnswering(
      "http://127.0.0.1:3000/",
      {},
      { url: "http://127.0.0.1:4000/next", headers: { [NO_ANSWER_HEADER]: "closed the connection" } },
    );
    const err = (await inScope(async () => {
      await gotoChecked(page, "http://127.0.0.1:3000/");
      settle();
      await throwIfGuardRefused(page);
    }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(NoAnswerError);
    expect(err.message.split("\n")).toEqual([
      "Could not open http://127.0.0.1:3000/: 127.0.0.1:4000 closed the connection, so there is no page to read. " +
        "Check that the site is running, then retry.",
      "Detail: The page sent the browser to 127.0.0.1:4000.",
    ]);
  });

  it("ignores the header over https, where the site writes every header", async () => {
    const { page } = pageAnswering("https://127.0.0.1:3000/", { [NO_ANSWER_HEADER]: "closed the connection" });
    await expect(inScope(() => gotoChecked(page, "https://127.0.0.1:3000/"))).resolves.not.toBeNull();
  });

  it("is page.goto outside a guard scope", async () => {
    const { page } = pageAnswering("http://127.0.0.1:3000/", { [NO_ANSWER_HEADER]: "closed the connection" });
    await expect(gotoChecked(page, "http://127.0.0.1:3000/")).resolves.not.toBeNull();
  });
});

describe("a pooled connection the site closed while it sat idle", () => {
  /**
   * A keep-alive site that answers the first request on each connection and
   * drops the connection when a second request arrives on it: what a site
   * that closed an idle connection looks like to the next request sent on it.
   */
  async function dropsSecondRequest(): Promise<{ port: number; connections: () => number }> {
    let connections = 0;
    const seen = new WeakMap<net.Socket, number>();
    const s = http.createServer((req, res) => {
      const n = (seen.get(req.socket) ?? 0) + 1;
      seen.set(req.socket, n);
      if (n > 1) {
        req.socket.destroy();
        return;
      }
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "text/plain" }).end(`answer ${connections}`));
    });
    s.on("connection", (sock) => {
      connections += 1;
      sockets.add(sock);
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    return { port: (s.address() as net.AddressInfo).port, connections: () => connections };
  }

  it("sends a request without a body again on a new connection", async () => {
    const site = await dropsSecondRequest();
    g = await startGuardProxy({ policy });
    expect((await viaProxy(g, `http://${SITE}:${site.port}/a`)).body).toBe("answer 1");
    const second = await viaProxy(g, `http://${SITE}:${site.port}/b`);
    expect(second.status).toBe(200);
    expect(second.headers[NO_ANSWER_HEADER]).toBeUndefined();
    expect(second.body).toBe("answer 2");
    expect(site.connections()).toBe(2);
  });

  it("does not send a request with a body again", async () => {
    const site = await dropsSecondRequest();
    g = await startGuardProxy({ policy });
    expect((await viaProxy(g, `http://${SITE}:${site.port}/a`)).status).toBe(200);
    const post = await viaProxy(g, `http://${SITE}:${site.port}/form`, { method: "POST", body: "a=1" });
    expect(post.status).toBe(502);
    expect(post.headers[NO_ANSWER_HEADER]).toBe("closed the connection");
    expect(site.connections()).toBe(1);
  });
});
