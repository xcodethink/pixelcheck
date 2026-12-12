/**
 * The network guard with a real browser, through the MCP dispatcher.
 *
 * A page from elsewhere ("site.test", which the test resolver points at a
 * server on 127.0.0.1 and PIXELCHECK_ALLOW_HOSTS allows by name on its own
 * port only) reaches for a "secret" service on a 127.0.0.1 port in every
 * way a page can: image, iframe, fetch, WebSocket, a Worker's WebSocket, a
 * name that resolves to it, a private LAN address, and a top-level 302. The
 * secret service must receive nothing, the page's own resources must load,
 * and the reply must say what was refused. (A page on 127.0.0.1 itself may
 * reach the machine's other ports; see net-guard-loopback.test.ts.)
 */
import * as http from "node:http";
import type * as net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../../src/core/net-guard/judge.js";
import { buildDefaultRegistry, makeCallToolHandler } from "../../src/mcp/server.js";

let page: http.Server;
let secret: http.Server;
let PAGE = 0;
let SECRET = 0;
const secretHits: string[] = [];
const pageHits: string[] = [];

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

beforeAll(async () => {
  secret = http.createServer((req, res) => {
    secretHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/plain" }).end("secret");
  });
  secret.on("upgrade", (req, socket) => {
    secretHits.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  SECRET = await listen(secret);

  page = http.createServer((req, res) => {
    pageHits.push(req.url ?? "");
    if (req.url === "/go") {
      res.writeHead(302, { location: `http://127.0.0.1:${SECRET}/top` }).end();
      return;
    }
    if (req.url === "/ok.png") {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      return;
    }
    const s = `http://127.0.0.1:${SECRET}`;
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Guard page</title>
<h1>Guard page</h1>
<img src="/ok.png">
<img src="${s}/img">
<img src="http://evil.test:${SECRET}/named">
<img src="http://10.0.0.1/lan.png">
<iframe src="${s}/frame"></iframe>
<script>
  fetch("${s}/fetch", { mode: "no-cors" }).catch(() => {});
  try { new WebSocket("ws://127.0.0.1:${SECRET}/ws"); } catch {}
  const w = new Worker(URL.createObjectURL(new Blob(['try { new WebSocket("ws://127.0.0.1:${SECRET}/wsw"); } catch {}'])));
</script>`);
  });
  PAGE = await listen(page);
  _setResolverForTests(async (host) => (host === "evil.test" || host === "site.test" ? ["127.0.0.1"] : ["93.184.216.34"]));
  vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", `site.test:${PAGE}`);
  vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
});

afterAll(async () => {
  _setResolverForTests(null);
  vi.unstubAllEnvs();
  await new Promise<void>((r) => page.close(() => r()));
  await new Promise<void>((r) => secret.close(() => r()));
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

describe("the network guard in a real browser", () => {
  it("lets the page load its own resources and refuses every way it reaches the other port", async () => {
    secretHits.length = 0;
    pageHits.length = 0;
    const r = await call("see", { url: `http://site.test:${PAGE}/`, wait_for: "networkidle" });
    expect(r.isError, r.text).toBe(false);
    expect(pageHits).toContain("/ok.png");
    expect(secretHits).toEqual([]);
    for (const target of [
      `http://127.0.0.1:${SECRET}/img`,
      `http://127.0.0.1:${SECRET}/frame`,
      `http://127.0.0.1:${SECRET}/fetch`,
      `http://evil.test:${SECRET}/named`,
      "http://10.0.0.1/lan.png",
      `127.0.0.1:${SECRET}`,
    ]) {
      expect(r.text, target).toContain(`- ${target} (`);
    }
    expect(r.text).toContain("resolved to 127.0.0.1");
  }, 90_000);

  it("refuses a top-level redirect to the other port before it is made", async () => {
    secretHits.length = 0;
    const r = await call("see", { url: `http://site.test:${PAGE}/go` });
    expect(secretHits).toEqual([]);
    expect(r.text).toContain(`- http://127.0.0.1:${SECRET}/top (this machine (loopback))`);
  }, 90_000);

  it("covers a goto step in act the same way", async () => {
    secretHits.length = 0;
    const r = await call("act", {
      url: `http://site.test:${PAGE}/ok.png`,
      steps: [{ type: "goto", url: `http://site.test:${PAGE}/go` }],
    });
    expect(secretHits).toEqual([]);
    expect(r.text).toContain(`- http://127.0.0.1:${SECRET}/top (`);
  }, 90_000);

  it("refuses a URL whose name resolves to a private address before starting a browser", async () => {
    secretHits.length = 0;
    const r = await call("see", { url: `http://evil.test:${SECRET}/` });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("resolves to 127.0.0.1");
    expect(secretHits).toEqual([]);
  }, 30_000);
});
