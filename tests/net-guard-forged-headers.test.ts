/**
 * A site cannot pass itself off as the guard's answer.
 *
 * The navigation reads `x-pixelcheck-blocked` and `x-pixelcheck-failed` on
 * a top-level response as the guard's 403 or 502 in place of the page. The
 * guard dropped a site's own copy of its other two headers on plain http,
 * but passed these two on, and over https the site writes every header the
 * browser sees. A page that sent them, at an address the guard had a record
 * for, was reported as refused or failed by the guard. The guard now drops
 * a site's copy of all four on plain http, and the navigation reads them
 * on plain http only, where the guard writes its own answers.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { gotoChecked } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { _setDialForTests, startGuardProxy, type FailedRequest, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { currentNetGuard, runWithNetGuard } from "../src/core/net-guard/scope.js";

/** A public test address the guard opens; connections to it go to the local test server. */
const SITE = "203.0.113.10";

const policy: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };

let g: GuardProxy | undefined;
const servers: net.Server[] = [];

beforeEach(() => {
  _setResolverForTests(async (host) => {
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
  _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
});
afterEach(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  await g?.close();
  g = undefined;
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

function viaProxy(guard: GuardProxy, url: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const proxy = new URL(guard.proxy.server);
  const auth = `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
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
    req.end();
  });
}

describe("the guard on plain http", () => {
  it("drops a site's own copy of the headers it puts on its 403 and 502", async () => {
    const s = http.createServer((_req, res) => {
      res
        .writeHead(200, {
          "content-type": "text/html",
          "x-pixelcheck-blocked": "metadata",
          "x-pixelcheck-failed": "upstream",
          "x-site": "kept",
        })
        .end("<title>Ordinary page</title>");
    });
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
    const port = (s.address() as net.AddressInfo).port;
    g = await startGuardProxy({ policy });
    const r = await viaProxy(g, `http://${SITE}:${port}/`);
    expect(r.status).toBe(200);
    expect(r.headers["x-pixelcheck-blocked"]).toBeUndefined();
    expect(r.headers["x-pixelcheck-failed"]).toBeUndefined();
    expect(r.headers["x-site"]).toBe("kept");
    expect(r.body).toBe("<title>Ordinary page</title>");
  });
});

/** A page whose goto answers `url` with `headers`, while the guard records a refusal and a failure for `url`. */
function pageAnswering(url: string, headers: Record<string, string>) {
  const listeners: Record<string, Array<(x: unknown) => void>> = {};
  const top = { frame: "top" };
  const answer = { url: () => url, headers: () => headers };
  const page = {
    mainFrame: () => top,
    on: (event: string, fn: (x: unknown) => void) => {
      (listeners[event] ??= []).push(fn);
    },
    goto: async (to: string) => {
      if (to === "about:blank") return null;
      const guard = currentNetGuard();
      guard?.blocked.push({ target: url, cls: "metadata" });
      const failed: FailedRequest = { target: url, via: "http://proxy.test:3128", from: "environment", reason: "refused the connection" };
      guard?.failed.push(failed);
      const req = {
        url: () => url,
        isNavigationRequest: () => true,
        frame: () => top,
        redirectedFrom: () => null,
        failure: () => null,
      };
      for (const fn of listeners.request ?? []) fn(req);
      for (const fn of listeners.response ?? []) fn({ ...answer, request: () => req });
      return answer;
    },
  };
  return { page: page as never, answer };
}

describe("the navigation", () => {
  it("does not read the guard's headers on an https page, which the site writes", async () => {
    for (const header of ["x-pixelcheck-blocked", "x-pixelcheck-failed"]) {
      const { page, answer } = pageAnswering("https://example.test/account", { [header]: "metadata" });
      await expect(runWithNetGuard(policy, () => gotoChecked(page, "https://example.test/account")).result).resolves.toBe(
        answer,
      );
    }
  });

  it("still fails on the guard's answer on plain http", async () => {
    const { page } = pageAnswering("http://example.test/account", { "x-pixelcheck-blocked": "metadata" });
    await expect(runWithNetGuard(policy, () => gotoChecked(page, "http://example.test/account")).result).rejects.toThrow(
      /network guard refused/,
    );
  });
});
