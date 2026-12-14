/**
 * The network guard with an upstream proxy it cannot use, in a real browser.
 *
 * A socks5:// proxy in the environment used to stop the guard from
 * starting, so every tool call failed, even for a page on this machine.
 * Now a page on this machine opens, and a page elsewhere fails with an
 * error that names the proxy, as does a page behind an http:// proxy that
 * is down, and a local page that sends the browser elsewhere once it has
 * loaded. No test here reaches the network: "remote.test" is resolved by
 * the test, and the browser hands it to the guard by name.
 */
import * as http from "node:http";
import * as net from "node:net";

import { expect, test } from "@playwright/test";
import { chromium } from "playwright";

import { openPageOnBrowser } from "../../../src/core/browser/open-page.js";
import { _setResolverForTests } from "../../../src/core/net-guard/judge.js";
import { UpstreamProxyError } from "../../../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../../../src/core/net-guard/policy.js";
import { closeScope, runWithNetGuard } from "../../../src/core/net-guard/scope.js";

let server: http.Server;
let PORT = 0;
let DEAD = 0;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    const sendTo = req.url === "/to-remote-tls" ? "https://remote.test/" : req.url === "/to-remote" ? "http://remote.test/" : undefined;
    const script = sendTo ? `<script>setTimeout(() => location.replace("${sendTo}"), 50)</script>` : "";
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Local page</title><p>here</p>${script}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  PORT = (server.address() as net.AddressInfo).port;
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
  DEAD = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  _setResolverForTests(async (host) => {
    if (host === "remote.test") return ["93.184.216.34"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});

test.afterAll(async () => {
  _setResolverForTests(null);
  await new Promise<void>((r) => server.close(() => r()));
});

function policyWith(upstream: URL): NetGuardPolicy {
  return { allowPrivate: false, allowHosts: [], upstream: { https: upstream, http: upstream, noProxy: [] } };
}

async function openGuarded(policy: NetGuardPolicy, url: string, settle = false): Promise<{ title?: string; error?: unknown }> {
  const browser = await chromium.launch();
  const guard = runWithNetGuard(policy, async () => {
    const opened = await openPageOnBrowser(browser, {
      url,
      viewport: { width: 800, height: 600 },
      locale: "en-US",
      timezone: "UTC",
      timeoutMs: 15_000,
      waitFor: "load",
      settle,
    });
    try {
      return await opened.page.title();
    } finally {
      await opened.close();
    }
  });
  try {
    return { title: await guard.result };
  } catch (error) {
    return { error };
  } finally {
    await closeScope(guard.scope);
    await browser.close().catch(() => {});
  }
}

test("a page on this machine opens with a socks5 proxy set", async () => {
  const { title, error } = await openGuarded(policyWith(new URL("socks5://127.0.0.1:1080")), `http://127.0.0.1:${PORT}/`);
  expect(error).toBeUndefined();
  expect(title).toBe("Local page");
});

test("a page elsewhere fails, naming the socks5 proxy the guard cannot use", async () => {
  const { error } = await openGuarded(policyWith(new URL("socks5://127.0.0.1:1080")), "https://remote.test/");
  expect(error).toBeInstanceOf(UpstreamProxyError);
  expect(String((error as Error).message).split("\n")[0]).toBe(
    "Could not open https://remote.test/: the proxy socks5://127.0.0.1:1080 is not an http:// proxy, " +
      "and the network guard can forward only through one.",
  );
});

test("a plain http page behind a proxy that is down fails, naming the proxy", async () => {
  const { error } = await openGuarded(policyWith(new URL(`http://127.0.0.1:${DEAD}`)), "http://remote.test/");
  expect(error).toBeInstanceOf(UpstreamProxyError);
  expect(String((error as Error).message).split("\n")[0]).toBe(
    `Could not open http://remote.test/: the proxy http://127.0.0.1:${DEAD} refused the connection: nothing is listening there.`,
  );
});

test("a local page that sends the browser elsewhere over https fails, naming the socks5 proxy", async () => {
  const { error } = await openGuarded(policyWith(new URL("socks5://127.0.0.1:1080")), `http://127.0.0.1:${PORT}/to-remote-tls`, true);
  expect(error).toBeInstanceOf(UpstreamProxyError);
  const [head, detail] = String((error as Error).message).split("\n");
  expect(head).toBe(
    `Could not open http://127.0.0.1:${PORT}/to-remote-tls: the proxy socks5://127.0.0.1:1080 is not an http:// proxy, ` +
      "and the network guard can forward only through one.",
  );
  expect(detail).toContain("The page sent the browser to remote.test:443.");
});

test("a local page that sends the browser elsewhere over http fails, naming the proxy that is down", async () => {
  const { error } = await openGuarded(policyWith(new URL(`http://127.0.0.1:${DEAD}`)), `http://127.0.0.1:${PORT}/to-remote`, true);
  expect(error).toBeInstanceOf(UpstreamProxyError);
  const [head, detail] = String((error as Error).message).split("\n");
  expect(head).toBe(
    `Could not open http://127.0.0.1:${PORT}/to-remote: the proxy http://127.0.0.1:${DEAD} refused the connection: nothing is listening there.`,
  );
  expect(detail).toContain("The page sent the browser to http://remote.test.");
});
