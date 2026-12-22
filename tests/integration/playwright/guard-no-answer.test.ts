/**
 * A plain http page that does not answer, opened through the network guard
 * in a real browser.
 *
 * The guard answered the browser with an empty 502 of its own when the
 * site closed the connection, and the page opened as if it were the site's:
 * an empty page, no error. Without the guard the browser reports the
 * connection error. Now the page fails to open and says why.
 */
import * as http from "node:http";
import * as net from "node:net";

import { expect, test } from "@playwright/test";
import { chromium } from "playwright";

import { openPageOnBrowser } from "../../../src/core/browser/open-page.js";
import { NoAnswerError } from "../../../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../../../src/core/net-guard/policy.js";
import { closeScope, runWithNetGuard } from "../../../src/core/net-guard/scope.js";

const policy: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };

let closing: net.Server;
let page: http.Server;
let CLOSING = 0;
let PAGE = 0;
const sockets = new Set<net.Socket>();

test.beforeAll(async () => {
  // Accepts each connection and closes it without answering. Unlike a port
  // nothing listens on, no other test can take it over.
  closing = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => sock.destroy());
    sock.destroy();
  });
  await new Promise<void>((r) => closing.listen(0, "127.0.0.1", () => r()));
  CLOSING = (closing.address() as net.AddressInfo).port;
  page = http.createServer((req, res) => {
    const script =
      req.url === "/sends-away" ? `<script>setTimeout(() => location.replace("http://127.0.0.1:${CLOSING}/"), 50)</script>` : "";
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Local page</title><p>here</p>${script}`);
  });
  await new Promise<void>((r) => page.listen(0, "127.0.0.1", () => r()));
  PAGE = (page.address() as net.AddressInfo).port;
});

test.afterAll(async () => {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => closing.close(() => r()));
  await new Promise<void>((r) => page.close(() => r()));
});

async function openGuarded(url: string, settle = false): Promise<{ title?: string; error?: unknown }> {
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

test("a page on this machine that closes the connection fails to open, and says why", async () => {
  const { title, error } = await openGuarded(`http://127.0.0.1:${CLOSING}/`);
  expect(title).toBeUndefined();
  expect(error).toBeInstanceOf(NoAnswerError);
  expect(String((error as Error).message).split("\n")[0]).toBe(
    `Could not open http://127.0.0.1:${CLOSING}/: 127.0.0.1:${CLOSING} closed the connection, so there is no page to read. ` +
      "Check that the site is running, then retry.",
  );
});

test("a page that sends the browser to one that closes the connection fails once it has settled", async () => {
  const { error } = await openGuarded(`http://127.0.0.1:${PAGE}/sends-away`, true);
  expect(error).toBeInstanceOf(NoAnswerError);
  expect(String((error as Error).message).split("\n")).toEqual([
    `Could not open http://127.0.0.1:${PAGE}/sends-away: 127.0.0.1:${CLOSING} closed the connection, so there is no page to read. ` +
      "Check that the site is running, then retry.",
    `Detail: The page sent the browser to 127.0.0.1:${CLOSING}.`,
  ]);
});

test("an https page that closes the connection fails with the browser's error, as before", async () => {
  const { title, error } = await openGuarded(`https://127.0.0.1:${CLOSING}/`);
  expect(title).toBeUndefined();
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(NoAnswerError);
  expect(String((error as Error).message)).toMatch(/net::ERR_/);
});

test("a page that answers opens as before", async () => {
  const { title, error } = await openGuarded(`http://127.0.0.1:${PAGE}/`);
  expect(error).toBeUndefined();
  expect(title).toBe("Local page");
});
