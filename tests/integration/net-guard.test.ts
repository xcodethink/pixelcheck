/**
 * The network guard with a real browser, through the MCP dispatcher.
 *
 * A page from elsewhere ("site.test", which the test resolver gives a public
 * address and the test's dial hook serves from 127.0.0.1) reaches for a "secret" service on a 127.0.0.1 port in every
 * way a page can: image, iframe, fetch, WebSocket, a Worker's WebSocket, a
 * name that resolves to it, a private LAN address, and a top-level 302. The
 * secret service must receive nothing, the page's own resources must load,
 * and the reply must say what was refused. (A page on 127.0.0.1 itself may
 * reach the machine's other ports; see net-guard-loopback.test.ts.) The same
 * holds behind a SOCKS5 proxy, which is asked for site.test's address alone.
 */
import * as dgram from "node:dgram";
import * as http from "node:http";
import type * as net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../../src/core/net-guard/judge.js";
import { _setDialForTests } from "../../src/core/net-guard/proxy.js";
import { buildDefaultRegistry, makeCallToolHandler } from "../../src/mcp/server.js";
import { startSocks5Server, type Socks5Server } from "../fixtures/socks5-server.js";

let page: http.Server;
let secret: http.Server;
let PAGE = 0;
let SECRET = 0;
const secretHits: string[] = [];
/** site.test's address: public as the guard judges it, served from 127.0.0.1. */
const SITE_ADDRESS = "203.0.113.10";
const pageHits: string[] = [];
let udp: dgram.Socket;
let UDP = 0;
const udpHits: string[] = [];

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

  udp = dgram.createSocket("udp4");
  udp.on("message", (msg, from) => udpHits.push(`${from.address}:${from.port} ${msg.length} bytes`));
  await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
  UDP = udp.address().port;

  page = http.createServer((req, res) => {
    pageHits.push(req.url ?? "");
    if (req.url === "/go") {
      res.writeHead(302, { location: `http://127.0.0.1:${SECRET}/top` }).end();
      return;
    }
    if (req.url === "/rtc") {
      // WebRTC sends STUN and TURN over UDP, which no HTTP proxy carries.
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>RTC page</title>
<h1>RTC page</h1>
<img src="/slow.png">
<script>
  for (const urls of ["stun:127.0.0.1:${UDP}", "turn:127.0.0.1:${UDP}?transport=udp"]) {
    const pc = new RTCPeerConnection({ iceServers: [{ urls, username: "u", credential: "p" }] });
    pc.createDataChannel("x");
    pc.createOffer().then((offer) => pc.setLocalDescription(offer));
  }
</script>`);
      return;
    }
    if (req.url === "/slow.png") {
      // Keeps the page loading while ICE gathering runs.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      }, 3000);
      return;
    }
    if (req.url === "/ok.png") {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
      return;
    }
    const s = `http://127.0.0.1:${SECRET}`;
    if (req.url === "/fetches") {
      // Goes for a file while its picture still loads.
      const go = `<script>setTimeout(() => { location.href = "${s}/file.csv"; }, 200)</script>`;
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Fetches</title><h1>Fetches</h1><img src="/slow.png">${go}`);
      return;
    }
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
  _setResolverForTests(async (host) => (host === "evil.test" ? ["127.0.0.1"] : host === "site.test" ? [SITE_ADDRESS] : ["93.184.216.34"]));
  _setDialForTests((address) => (address === SITE_ADDRESS ? "127.0.0.1" : address));
  vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "");
  vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
});

afterAll(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  vi.unstubAllEnvs();
  await new Promise<void>((r) => page.close(() => r()));
  await new Promise<void>((r) => secret.close(() => r()));
  await new Promise<void>((r) => udp.close(() => r()));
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

describe.each([
  ["connecting directly", false],
  ["behind a socks5:// proxy", true],
])("%s", (_how, behind) => {
  let socks: Socks5Server;
  beforeAll(async () => {
    socks = await startSocks5Server({
      dial: (host, port) => (host === SITE_ADDRESS && port === PAGE ? { host: "127.0.0.1", port } : undefined),
    });
    vi.stubEnv("ALL_PROXY", behind ? socks.url.href : "");
  });
  afterAll(async () => {
    vi.stubEnv("ALL_PROXY", "");
    // The proxy is asked for the page's own site alone, at the judged address: nothing refused, and no name.
    expect([...new Set(socks.asked)]).toEqual(behind ? [`ip4 ${SITE_ADDRESS}:${PAGE}`] : []);
    await socks.close();
  });

  describe("the network guard in a real browser", () => {
    it("lets the page load its own resources and refuses every way it reaches the other port", async () => {
      secretHits.length = 0;
      pageHits.length = 0;
      const r = await call("see", { url: `http://site.test:${PAGE}/`, wait_for: "networkidle" });
      expect(r.isError, r.text).toBe(false);
      expect(pageHits).toContain("/ok.png");
      expect(secretHits).toEqual([]);
      // The notice names where each refused request went, not its path.
      for (const place of [
        `http://127.0.0.1:${SECRET}`,
        `http://evil.test:${SECRET}`,
        "http://10.0.0.1",
        `127.0.0.1:${SECRET}`,
      ]) {
        expect(r.text, place).toContain(`- ${place} (`);
      }
      expect(r.text).not.toMatch(/- http:\/\/127\.0\.0\.1:\d+\/(img|frame|fetch) \(/);
      expect(r.text).toContain("resolved to 127.0.0.1");
    }, 90_000);

    it("refuses a top-level redirect to the other port before it is made", async () => {
      secretHits.length = 0;
      const r = await call("see", { url: `http://site.test:${PAGE}/go` });
      expect(secretHits).toEqual([]);
      expect(r.text).toContain(`- http://127.0.0.1:${SECRET} (this machine (loopback))`);
    }, 90_000);

    it("covers a goto step in act the same way", async () => {
      secretHits.length = 0;
      const r = await call("act", {
        url: `http://site.test:${PAGE}/ok.png`,
        steps: [{ type: "goto", url: `http://site.test:${PAGE}/go` }],
      });
      expect(secretHits).toEqual([]);
      expect(r.text).toContain(`- http://127.0.0.1:${SECRET} (`);
    }, 90_000);

    it("says that it refused the file a page went for before it had loaded, not that the page stayed", async () => {
      secretHits.length = 0;
      const url = `http://site.test:${PAGE}/fetches`;
      const refused = `Could not open ${url}: PixelCheck's network guard refused http://127.0.0.1:${SECRET} (this machine (loopback)), so there is no page to read.`;
      const replies = await Promise.all([
        call("see", { url }),
        call("act", { url, steps: [{ type: "wait", ms: 10 }] }),
        call("act", { url: `http://site.test:${PAGE}/ok.png`, steps: [{ type: "goto", url }] }),
      ]);
      for (const r of replies) {
        expect(r.isError, r.text).toBe(true);
        expect(r.text).toContain(refused);
        expect(r.text).not.toMatch(/download|It stayed as it was/);
      }
      expect(secretHits).toEqual([]);
    }, 90_000);

    it("refuses a URL whose name resolves to a private address before starting a browser", async () => {
      secretHits.length = 0;
      const r = await call("see", { url: `http://evil.test:${SECRET}/` });
      expect(r.isError).toBe(true);
      expect(r.text).toContain("resolves to 127.0.0.1");
      expect(secretHits).toEqual([]);
    }, 30_000);
  });

  describe("browser settings inside a guarded call", () => {
    it("sends no WebRTC UDP to this machine", async () => {
      udpHits.length = 0;
      const r = await call("see", { url: `http://site.test:${PAGE}/rtc` });
      expect(r.isError, r.text).toBe(false);
      // Give ICE gathering time to send anything it was going to send.
      await new Promise((resolve) => setTimeout(resolve, 1500));
      expect(udpHits).toEqual([]);
    }, 90_000);

    it("keeps this machine behind the guard when Playwright is told not to proxy loopback", async () => {
      // Playwright routes loopback through a context's proxy unless this is set;
      // a page from elsewhere must not reach this machine either way.
      vi.stubEnv("PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK", "1");
      try {
        secretHits.length = 0;
        const r = await call("see", { url: `http://site.test:${PAGE}/`, wait_for: "networkidle" });
        expect(r.isError, r.text).toBe(false);
        expect(secretHits).toEqual([]);
        expect(r.text).toContain(`- http://127.0.0.1:${SECRET} (`);
      } finally {
        vi.stubEnv("PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK", "");
      }
    }, 90_000);
  });
});
