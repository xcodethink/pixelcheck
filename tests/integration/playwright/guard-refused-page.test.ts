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
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { expect, test } from "@playwright/test";
import { chromium } from "playwright";

import { openPageOnBrowser, type OpenPageConfig } from "../../../src/core/browser/open-page.js";
import { act } from "../../../src/core/primitives/act.js";
import { see } from "../../../src/core/primitives/see.js";
import { GuardRefusedPageError } from "../../../src/core/net-guard/navigation.js";
import { policyFromEnv } from "../../../src/core/net-guard/policy.js";
import { closeScope, runWithNetGuard } from "../../../src/core/net-guard/scope.js";

let server: http.Server;
let PORT = 0;
/** Answers a TLS hello with garbage, after a pause: an https server that is broken, not refused. */
let broken: net.Server;
let BROKEN = 0;

const META_URL = "http://169.254.169.254/latest/meta-data/iam/";
const html = (res: http.ServerResponse, body: string): void => {
  res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>${body}`);
};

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
    if (req.url === "/meta-refresh") {
      html(res, `<meta http-equiv="refresh" content="0;url=${META_URL}"><title>Moving</title><p>moving</p>`);
      return;
    }
    if (req.url === "/js-redirect") {
      html(res, `<title>Moving</title><p>moving</p><script>setTimeout(() => location.replace("${META_URL}"), 50)</script>`);
      return;
    }
    if (req.url === "/js-to-lan-tls") {
      html(res, `<title>Moving</title><p>moving</p><script>setTimeout(() => location.replace("https://10.0.0.1/admin"), 50)</script>`);
      return;
    }
    if (req.url === "/late-redirect") {
      // Long after the settle step has finished.
      html(res, `<title>Late</title><p>late</p><script>setTimeout(() => location.replace("${META_URL}"), 4000)</script>`);
      return;
    }
    if (req.url === "/link-to-metadata") {
      html(res, `<title>Links</title><a id="go" href="${META_URL}">metadata</a>`);
      return;
    }
    if (req.url === "/poller") {
      html(res, `<title>Poller</title><p>poll</p><script>setInterval(() => fetch("http://10.0.0.9/poll", { mode: "no-cors" }).catch(() => {}), 30)</script>`);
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
  broken = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.once("data", () => setTimeout(() => socket.end("garbage\r\n\r\n"), 400));
  });
  await new Promise<void>((r) => broken.listen(0, "127.0.0.1", () => r()));
  BROKEN = (broken.address() as net.AddressInfo).port;
});

test.afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await new Promise<void>((r) => broken.close(() => r()));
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

/** `see` on `path` inside a guard scope, as the MCP tool does. */
async function seeGuarded(at: string) {
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-refused-see-"));
  const guard = runWithNetGuard(policyFromEnv(), () =>
    see({ url: `http://127.0.0.1:${PORT}${at}`, artifactsRoot, includeConsole: false }),
  );
  try {
    return await guard.result;
  } finally {
    await closeScope(guard.scope);
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
  }
}

const SENT_THERE: Array<[string, string]> = [
  ["/meta-refresh", "refused http://169.254.169.254 (a cloud metadata endpoint)"],
  ["/js-redirect", "refused http://169.254.169.254 (a cloud metadata endpoint)"],
  ["/js-to-lan-tls", "refused 10.0.0.1:443 (a private network address)"],
];

for (const [at, refused] of SENT_THERE) {
  test(`see fails when the page itself sends the browser where the guard refuses (${at})`, async () => {
    const r = await seeGuarded(at);
    expect(r.status).toBe("error");
    expect(r.error).toContain(refused);
    expect(r.error).toContain("Detail: the page sent the browser there");
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  });
}

test("an act goto step fails when the page it opened sends the browser where the guard refuses", async () => {
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-refused-act-js-"));
  const guard = runWithNetGuard(policyFromEnv(), () =>
    act({
      url: `http://127.0.0.1:${PORT}/`,
      steps: [
        { type: "goto", url: `http://127.0.0.1:${PORT}/js-redirect`, wait_for: "networkidle" },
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
  } finally {
    await closeScope(guard.scope);
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
  }
});

test("an act goto step fails when its selector shows up only on the guard's page", async () => {
  // The guard's 403 is plain text, which Chromium shows in a <pre>; the page itself has none.
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-refused-act-sel-"));
  const guard = runWithNetGuard(policyFromEnv(), () =>
    act({
      url: `http://127.0.0.1:${PORT}/`,
      steps: [
        {
          type: "goto",
          url: `http://127.0.0.1:${PORT}/js-redirect`,
          wait_for: { type: "selector", selector: "pre" },
          timeout_ms: 10_000,
        },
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
    expect(r.steps[0]?.error).toContain("Detail: the page sent the browser there");
  } finally {
    await closeScope(guard.scope);
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
  }
});

test("an act step fails when the page sends the browser where the guard refuses after it settled", async () => {
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-refused-act-late-"));
  const guard = runWithNetGuard(policyFromEnv(), () =>
    act({
      url: `http://127.0.0.1:${PORT}/late-redirect`,
      steps: [
        { type: "wait", ms: 6_000 },
        { type: "wait", ms: 10 },
      ],
      engine: "playwright",
      stopOnError: true,
      artifactsRoot,
    }),
  );
  try {
    const r = await guard.result;
    expect(r.status).toBe("error");
    expect(r.steps[0]?.status).toBe("error");
    expect(r.steps[0]?.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.steps[0]?.error).toContain("Detail: the page sent the browser there");
    expect(r.steps[1]?.status).toBe("skipped");
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  } finally {
    await closeScope(guard.scope);
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
  }
});

test("an act click that follows a link where the guard refuses fails that step", async () => {
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-refused-act-click-"));
  const guard = runWithNetGuard(policyFromEnv(), () =>
    act({
      url: `http://127.0.0.1:${PORT}/link-to-metadata`,
      steps: [
        { type: "click", selector: "#go" },
        { type: "wait", ms: 10 },
      ],
      engine: "playwright",
      stopOnError: true,
      artifactsRoot,
    }),
  );
  try {
    const r = await guard.result;
    expect(r.status).toBe("error");
    expect(r.steps[0]?.status).toBe("error");
    expect(r.steps[0]?.error).toContain("refused http://169.254.169.254 (a cloud metadata endpoint)");
    expect(r.steps[1]?.status).toBe("skipped");
    expect(r.url_final).not.toContain("169.254.169.254");
    expect(JSON.stringify(r)).not.toContain("PixelCheck blocked this request");
  } finally {
    await closeScope(guard.scope);
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
  }
});

test("a broken https server is not blamed on what the old page asked for meanwhile", async () => {
  const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pc-refused-blame-"));
  const guard = runWithNetGuard(policyFromEnv(), () =>
    act({
      url: `http://127.0.0.1:${PORT}/poller`,
      steps: [
        { type: "wait", ms: 200 },
        { type: "goto", url: `https://127.0.0.1:${BROKEN}/` },
      ],
      engine: "playwright",
      stopOnError: true,
      artifactsRoot,
    }),
  );
  try {
    const r = await guard.result;
    // The old page's requests were refused while the goto was under way.
    expect(guard.scope.blocked.filter((b) => b.target.startsWith("http://10.0.0.9")).length).toBeGreaterThan(1);
    expect(r.steps[1]?.status).toBe("error");
    expect(r.steps[1]?.error).toMatch(/net::ERR_/);
    expect(r.steps[1]?.error).not.toContain("network guard refused");
  } finally {
    await closeScope(guard.scope);
    fs.rmSync(artifactsRoot, { recursive: true, force: true });
  }
});
