/**
 * The look at each address before a run, sent through the network guard:
 * what is said of a site that keeps silent, sends the reader to something
 * that is no web page, or lies behind a proxy that does not carry it.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { probeThroughGuard } from "../src/core/net-guard/probe.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { runWithNetGuard } from "../src/core/net-guard/scope.js";
import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { _setDialForTests } from "../src/core/net-guard/proxy.js";

let site: http.Server;
let port = 0;
const sockets = new Set<net.Socket>();
let answer: http.RequestListener;

const listen = (server: net.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
const probe = (url: string, over: Partial<NetGuardPolicy> = {}, timeoutMs = 5_000) =>
  runWithNetGuard({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] }, ...over }, () => probeThroughGuard(url, { headers: {}, timeoutMs })).result;

beforeEach(async () => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
  site = http.createServer((req, res) => answer(req, res));
  site.on("connection", (socket) => sockets.add(socket));
  port = await listen(site);
  _setResolverForTests(async () => ["203.0.113.10"]);
  _setDialForTests((address) => (address === "203.0.113.10" ? "127.0.0.1" : address));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  _setResolverForTests(null);
  _setDialForTests(null);
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  await new Promise<void>((resolve) => site.close(() => resolve()));
});

describe("the look at an address before a run", () => {
  it("gives up on a site that never answers, and says after how long", async () => {
    answer = () => undefined;
    await expect(probe(`http://slow.test:${port}/`, {}, 1_000)).rejects.toThrow(`slow.test:${port} did not answer within 1 s`);
  });

  it("does not follow a site to an address that is no web page", async () => {
    answer = (_req, res) => res.writeHead(302, { location: "mailto:shop@example.com" }).end();
    expect(await probe(`http://shop.test:${port}/`)).toEqual({ status: 302 });
  });

  it("follows a redirect that leaves out the site, and tells the last page's status", async () => {
    const asked: string[] = [];
    answer = (req, res) => {
      asked.push(req.url!);
      if (req.url === "/") res.writeHead(301, { location: "/shop?a=1" }).end();
      else res.writeHead(404).end();
    };
    expect(await probe(`http://shop.test:${port}/`)).toEqual({ status: 404 });
    expect(asked).toEqual(["/", "/shop?a=1"]);
  });

  it("does not take the answer of a proxy that fails for one of the site", async () => {
    // Nothing listens there any more.
    const gone = net.createServer();
    const at = await listen(gone);
    await new Promise<void>((resolve) => gone.close(() => resolve()));
    const upstream = new URL(`http://127.0.0.1:${at}`);
    await expect(probe("http://shop.test/", { upstream: { http: upstream, https: upstream, noProxy: [] } })).rejects.toThrow("the proxy did not carry the request to shop.test");
  });

  it("is not made without the guard, which would then not judge the address", async () => {
    answer = (_req, res) => res.end();
    await expect(probeThroughGuard(`http://shop.test:${port}/`, { headers: {}, timeoutMs: 1_000 })).rejects.toThrow("no network guard to probe through");
  });
});
