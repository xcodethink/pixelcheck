/**
 * A page that sends many refused requests, in a real browser, through the
 * MCP dispatcher.
 *
 * The guard kept a record of every refused request, with the path the page
 * chose, so a page could grow the server's memory without limit. It now
 * keeps the first 50 and counts the rest. The reply says how many were
 * left out, and a navigation the guard refuses after that still fails
 * instead of returning the guard's 403 as the page.
 *
 * "site.test" gets a public address from the test resolver and is served
 * from 127.0.0.1 through the test's dial hook; 10.0.0.1 is refused as a
 * private address before any connection is made.
 */
import * as http from "node:http";
import type * as net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../../src/core/net-guard/judge.js";
import { _setDialForTests } from "../../src/core/net-guard/proxy.js";
import { buildDefaultRegistry, makeCallToolHandler } from "../../src/mcp/server.js";

/** site.test's address: public as the guard judges it, served from 127.0.0.1. */
const SITE_ADDRESS = "203.0.113.10";
const IMAGES = 80;

// Each image goes to a private address with a long path of its own, and is
// refused; #done appears once every one has failed.
const FLOOD = `<!doctype html><title>Flood</title><h1>Flood</h1>
<script>
  const pad = "p".repeat(2000);
  let settled = 0;
  for (let i = 0; i < ${IMAGES}; i++) {
    const img = new Image();
    img.onload = img.onerror = () => {
      if (++settled < ${IMAGES}) return;
      const p = document.createElement("p");
      p.id = "done";
      p.textContent = "done";
      document.body.append(p);
    };
    img.src = "http://10.0.0.1/" + i + "-" + pad + ".png";
  }
</script>`;

let server: http.Server;
let PORT = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/go") {
      res.writeHead(302, { location: "http://10.0.0.1/top" }).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(FLOOD);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  PORT = (server.address() as net.AddressInfo).port;
  _setResolverForTests(async (host) => (host === "site.test" ? [SITE_ADDRESS] : ["93.184.216.34"]));
  _setDialForTests((address) => (address === SITE_ADDRESS ? "127.0.0.1" : address));
  vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "");
  vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
});

afterAll(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  vi.unstubAllEnvs();
  await new Promise<void>((r) => server.close(() => r()));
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

describe("a page that sends many refused requests", () => {
  it("gets a notice that names where the first went and counts the rest", async () => {
    const r = await call("see", { url: `http://site.test:${PORT}/flood`, wait_for: "#done" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("- http://10.0.0.1 (a private network address)\n");
    expect(r.text).toContain(`- and ${IMAGES - 50} more requests after the first 50, counted but not listed.`);
  }, 90_000);

  it("still fails a navigation the guard refuses after that", async () => {
    const r = await call("act", {
      url: `http://site.test:${PORT}/flood`,
      steps: [
        { type: "wait_for", selector: "#done" },
        { type: "goto", url: `http://site.test:${PORT}/go` },
      ],
    });
    expect(r.text).toContain("network guard refused http://10.0.0.1 (a private network address)");
    expect(r.text).toContain(`- and ${IMAGES + 1 - 50} more requests after the first 50, counted but not listed.`);
  }, 90_000);
});
