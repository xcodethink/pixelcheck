/**
 * When the network guard refuses the document itself, opening the page fails.
 *
 * A page on 127.0.0.1 redirects to an address the guard refuses. Before,
 * the browser showed the guard's 403 page (or an error page for https),
 * and the call reported it as the site's content with status ok. Now
 * opening the page fails with an error that names the refused address,
 * and a site cannot cause that by sending the guard's header itself.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { expect, test } from "@playwright/test";
import { chromium } from "playwright";

import { openPageOnBrowser, type OpenPageConfig } from "../../../src/core/browser/open-page.js";
import { act } from "../../../src/core/primitives/act.js";
import { GuardRefusedPageError } from "../../../src/core/net-guard/navigation.js";
import { policyFromEnv } from "../../../src/core/net-guard/policy.js";
import { closeScope, runWithNetGuard } from "../../../src/core/net-guard/scope.js";

let server: http.Server;
let PORT = 0;

test.beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/to-metadata") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/iam/" }).end();
      return;
    }
    if (req.url === "/to-lan-tls") {
      res.writeHead(302, { location: "https://10.0.0.1/admin" }).end();
      return;
    }
    if (req.url === "/claims-blocked") {
      res
        .writeHead(200, { "content-type": "text/html", "x-pixelcheck-blocked": "metadata" })
        .end("<!doctype html><title>Ordinary page</title><p>hello</p>");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Home</title><p>home</p>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  PORT = (server.address() as net.AddressInfo).port;
});

test.afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

function config(at: string): OpenPageConfig {
  return {
    url: `http://127.0.0.1:${PORT}${at}`,
    viewport: { width: 800, height: 600 },
    locale: "en-US",
    timezone: "UTC",
    timeoutMs: 15_000,
    waitFor: "load",
  };
}

/** Open `path` inside a guard scope, as an MCP tool call does. */
async function openGuarded(at: string): Promise<{ title?: string; error?: unknown }> {
  const browser = await chromium.launch();
  const guard = runWithNetGuard(policyFromEnv(), async () => {
    const opened = await openPageOnBrowser(browser, config(at));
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

test("a redirect to the metadata endpoint fails instead of reading the guard's page", async () => {
  const { title, error } = await openGuarded("/to-metadata");
  expect(title).toBeUndefined();
  expect(error).toBeInstanceOf(GuardRefusedPageError);
  const [head, detail] = String((error as Error).message).split("\n");
  expect(head).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
  expect(head).not.toContain("/latest/meta-data");
  expect(detail).toBe("Detail: the page redirected there, and the guard answered 403 in its place.");
});

test("an https redirect to a private address fails the same way", async () => {
  const { title, error } = await openGuarded("/to-lan-tls");
  expect(title).toBeUndefined();
  expect(error).toBeInstanceOf(GuardRefusedPageError);
  expect(String((error as Error).message)).toContain("refused 10.0.0.1:443 (a private network address)");
});

test("a page that sends the guard's header itself still opens", async () => {
  const { title, error } = await openGuarded("/claims-blocked");
  expect(error).toBeUndefined();
  expect(title).toBe("Ordinary page");
});

test("an act goto step that the guard refuses fails, and the steps after it do not run", async () => {
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-refused-act-"));
  const guard = runWithNetGuard(policyFromEnv(), () =>
    act({
      url: `http://127.0.0.1:${PORT}/`,
      steps: [
        { type: "goto", url: `http://127.0.0.1:${PORT}/to-metadata` },
        { type: "wait", ms: 10 },
      ],
      engine: "playwright",
      stopOnError: true,
      artifactsRoot,
    }),
  );
  try {
    const r = await guard.result;
    expect(r.steps[0]?.status).toBe("error");
    expect(r.steps[0]?.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.steps[1]?.status).toBe("skipped");
    expect(r.url_final).not.toContain("169.254.169.254");
  } finally {
    await closeScope(guard.scope);
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
  }
});
