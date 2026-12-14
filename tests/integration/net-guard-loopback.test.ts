/**
 * Loopback with a real browser, through the MCP dispatcher, with no
 * setting for this machine.
 *
 * - A local dev page opens, and loads from its own port and a sibling port,
 *   including by fetch under the other spelling (localhost calling 127.0.0.1).
 * - A sign-in round trip through another site comes back to the local page;
 *   a callback to a different local port is refused.
 * - In act, each goto step starts a new chain: a public page reached by goto
 *   cannot send the browser back to the local page opened before it, and a
 *   local page reached by goto opens.
 * - PIXELCHECK_BLOCK_LOOPBACK=1 refuses the local page before a browser starts.
 *
 * "site.test" plays a site elsewhere: the test resolver gives it a public
 * address, which the guard judges as public, and the test's dial hook has
 * the guard reach that address on a server on 127.0.0.1. The browser never
 * resolves it; the guard proxy does.
 */
import * as http from "node:http";
import type * as net from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../../src/core/net-guard/judge.js";
import { _setDialForTests } from "../../src/core/net-guard/proxy.js";
import { buildDefaultRegistry, makeCallToolHandler } from "../../src/mcp/server.js";

let APP = 0;
let SIB = 0;
let SECRET = 0;
let PUB = 0;
/** site.test's address: public as the guard judges it, served from 127.0.0.1. */
const SITE_ADDRESS = "203.0.113.10";
const appHits: string[] = [];
const sibHits: string[] = [];
const secretHits: string[] = [];
const servers: http.Server[] = [];

function serve(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

beforeAll(async () => {
  SIB = await serve((req, res) => {
    sibHits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "image/svg+xml" }).end(SVG);
  });
  SECRET = await serve((req, res) => {
    secretHits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "text/html" }).end("<title>Secret</title>");
  });
  PUB = await serve((req, res) => {
    const u = new URL(req.url ?? "/", "http://site.test");
    if (u.pathname === "/auth") {
      res.writeHead(302, { location: u.searchParams.get("next") ?? "/" }).end();
      return;
    }
    if (u.pathname === "/bounce") {
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(`<title>Bounce</title><script>location.href = "http://localhost:${APP}/again";</script>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end("<title>Public</title><h1>Public</h1>");
  });
  APP = await serve((req, res) => {
    appHits.push(req.url ?? "");
    const back = (port: number): string => `http://site.test:${PUB}/auth?next=${encodeURIComponent(`http://localhost:${port}/callback`)}`;
    if (req.url === "/own.png") {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end(SVG);
    } else if (req.url === "/login") {
      res.writeHead(302, { location: back(APP) }).end();
    } else if (req.url === "/login-elsewhere") {
      res.writeHead(302, { location: back(SECRET) }).end();
    } else if (req.url === "/callback") {
      res.writeHead(200, { "content-type": "text/html" }).end("<title>Signed in</title><h1>Signed in</h1>");
    } else {
      res
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<!doctype html><title>Dev app</title><h1>Dev app</h1><img src="/own.png"><img src="http://localhost:${SIB}/sib.png">` +
            `<script>fetch("http://127.0.0.1:${SIB}/api").catch(() => {});</script>`,
        );
    }
  });
  _setResolverForTests(async (host) => (host === "site.test" ? [SITE_ADDRESS] : ["93.184.216.34"]));
  _setDialForTests((address) => (address === SITE_ADDRESS ? "127.0.0.1" : address));
  vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "");
  vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
  vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "");
});

afterEach(() => {
  appHits.length = 0;
  sibHits.length = 0;
  secretHits.length = 0;
});

afterAll(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  vi.unstubAllEnvs();
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

const handle = makeCallToolHandler(buildDefaultRegistry(), () => undefined, () => null, () => null);

async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const reply = (await handle({ method: "tools/call", params: { name, arguments: args } }, {
    signal: new AbortController().signal,
    requestId: 1,
    sendNotification: async () => {},
    sendRequest: async () => ({}) as never,
  } as never)) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
  return { isError: reply.isError === true, text: reply.content.map((c) => c.text ?? "").join("\n") };
}

describe("loopback in a real browser, with no setting", () => {
  it("opens a local dev page, which loads from its own port and a sibling port", async () => {
    const r = await call("see", { url: `http://localhost:${APP}/`, wait_for: "networkidle" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("Dev app");
    expect(appHits).toEqual(expect.arrayContaining(["/", "/own.png"]));
    expect([...sibHits].sort()).toEqual(["/api", "/sib.png"]);
    expect(r.text).not.toContain("Network guard:");
  }, 90_000);

  it("comes back from a sign-in on another site to the local page it started on", async () => {
    const r = await call("see", { url: `http://localhost:${APP}/login` });
    expect(r.isError, r.text).toBe(false);
    expect(appHits).toEqual(["/login", "/callback"]);
    expect(r.text).toContain("Signed in");
    expect(r.text).not.toContain("Network guard:");
  }, 90_000);

  it("refuses a callback to a different local port", async () => {
    const r = await call("see", { url: `http://localhost:${APP}/login-elsewhere` });
    expect(secretHits).toEqual([]);
    expect(r.text).toContain(`- http://localhost:${SECRET} (`);
  }, 90_000);

  it("starts a new chain at each goto step in act", async () => {
    // Local first, then a public page that tries to send the browser back.
    const back = await call("act", {
      url: `http://localhost:${APP}/`,
      steps: [{ type: "goto", url: `http://site.test:${PUB}/bounce` }],
    });
    expect(appHits).not.toContain("/again");
    expect(back.text).toContain(`- http://localhost:${APP} (`);
    appHits.length = 0;
    // Public first, then a local page by goto.
    const forward = await call("act", {
      url: `http://site.test:${PUB}/`,
      steps: [{ type: "goto", url: `http://localhost:${APP}/callback` }],
    });
    expect(forward.isError, forward.text).toBe(false);
    expect(appHits).toEqual(["/callback"]);
    expect(forward.text).not.toContain("Network guard:");
  }, 90_000);

  it("refuses a local page before a browser starts with PIXELCHECK_BLOCK_LOOPBACK=1", async () => {
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    try {
      const r = await call("see", { url: `http://localhost:${APP}/` });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("PIXELCHECK_BLOCK_LOOPBACK=1");
      expect(appHits).toEqual([]);
    } finally {
      vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "");
    }
  }, 30_000);
});
