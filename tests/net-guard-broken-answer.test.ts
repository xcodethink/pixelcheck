/**
 * A site's answer that breaks part-way through. The network guard passes
 * the site's answer to the browser as it arrives; when the answer then
 * failed (a chunked body ending in a trailer Node will not read, a body
 * shorter than its Content-Length, a connection reset mid-chunk), the guard
 * ended its own answer as if it were complete. The rest of the site's bytes
 * still flowed into it, which raised an error no handler caught: the MCP
 * server running the guard exited, so one page could stop every later tool
 * call. A short body left the browser waiting for bytes that never came.
 *
 * Now a broken answer is cut off: the browser sees an incomplete response,
 * the guard keeps serving, and nothing is thrown.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { _setDialForTests, startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";

/** A public test address the guard opens; connections to it go to the local test servers. */
const SITE = "203.0.113.10";

const policy = (): NetGuardPolicy => ({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } });

let g: GuardProxy | undefined;
const servers: net.Server[] = [];
const uncaught: unknown[] = [];
const onUncaught = (err: unknown): void => {
  uncaught.push(err);
};

afterEach(async () => {
  process.off("uncaughtException", onUncaught);
  _setDialForTests(null);
  await g?.close();
  g = undefined;
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

/** A server on 127.0.0.1 that writes `raw` byte for byte and closes after `closeAfterMs`. */
async function rawServer(raw: string, closeAfterMs = 100): Promise<number> {
  const s = net.createServer((sock) => {
    sock.on("error", () => sock.destroy());
    sock.once("data", () => {
      sock.write(Buffer.from(raw, "latin1"));
      setTimeout(() => sock.destroy(), closeAfterMs);
    });
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return (s.address() as net.AddressInfo).port;
}

interface Outcome {
  /** "complete" when the body ended normally; "cut" when it was cut off; "error" when no answer began. */
  kind: "complete" | "cut" | "error" | "hung";
  status?: number;
  body: string;
  ms: number;
}

function fetchViaGuard(guard: GuardProxy, url: string): Promise<Outcome> {
  const proxy = new URL(guard.proxy.server);
  const auth = `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
  const t0 = Date.now();
  return new Promise((resolve) => {
    let body = "";
    let settled = false;
    const done = (o: Omit<Outcome, "body" | "ms">): void => {
      if (settled) return;
      settled = true;
      resolve({ ...o, body, ms: Date.now() - t0 });
    };
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host, "proxy-authorization": auth },
        agent: false,
      },
      (res) => {
        res.on("data", (d) => (body += d));
        res.on("end", () => done({ kind: res.complete ? "complete" : "cut", status: res.statusCode }));
        res.on("aborted", () => done({ kind: "cut", status: res.statusCode }));
        res.on("error", () => done({ kind: "cut", status: res.statusCode }));
      },
    );
    req.setTimeout(4000, () => {
      done({ kind: "hung" });
      req.destroy();
    });
    req.on("error", () => done({ kind: "error" }));
    req.end();
  });
}

const CASES: Array<[string, string]> = [
  ["a chunked body ending in a trailer Node will not read", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X-T\r\n\r\n2\r\nok\r\n0\r\nX-T: a\x01b\r\n\r\n"],
  ["a body shorter than its Content-Length", "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nabc"],
  ["a connection reset in the middle of a chunked body", "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"],
];

describe("a site's answer that breaks part-way through", () => {
  for (const [name, raw] of CASES) {
    it(`cuts the browser's answer off for ${name}, and keeps serving`, async () => {
      process.on("uncaughtException", onUncaught);
      uncaught.length = 0;
      const bad = await rawServer(raw);
      const good = await rawServer("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
      _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
      g = await startGuardProxy({ policy: policy() });

      const first = await fetchViaGuard(g, `http://${SITE}:${bad}/x`);
      expect(first.kind === "cut" || first.kind === "error", JSON.stringify(first)).toBe(true);
      expect(first.ms).toBeLessThan(3000);

      // Give any late error from the broken answer time to surface.
      await new Promise((r) => setTimeout(r, 300));
      expect(uncaught).toEqual([]);

      const second = await fetchViaGuard(g, `http://${SITE}:${good}/y`);
      expect(second).toMatchObject({ kind: "complete", status: 200, body: "ok" });
    });
  }

  it("answers 502 when the site switches protocols on a plain request, and keeps serving", async () => {
    const bad = await rawServer("HTTP/1.1 101 Switching Protocols\r\nUpgrade: foo\r\nConnection: Upgrade\r\n\r\nrawbytes", 1000);
    const good = await rawServer("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    const first = await fetchViaGuard(g, `http://${SITE}:${bad}/x`);
    expect(first).toMatchObject({ kind: "complete", status: 502 });
    expect(first.body).toContain("switched protocols");
    expect(first.ms).toBeLessThan(3000);
    const second = await fetchViaGuard(g, `http://${SITE}:${good}/y`);
    expect(second).toMatchObject({ kind: "complete", status: 200, body: "ok" });
  });

  it("resets the browser's connection when told to, for WebKit, which takes one that is only closed for the end of the answer", async () => {
    const port = await rawServer(CASES[2]![1]);
    _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    const { proxy } = g;
    /** How the connection ends for the browser. */
    const ends = (): Promise<string> =>
      new Promise((resolve) => {
        const { hostname, port: proxyPort } = new URL(proxy.server);
        const auth = Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64");
        const socket = net.connect(Number(proxyPort), hostname);
        socket.on("error", (err: NodeJS.ErrnoException) => resolve(err.code!));
        socket.on("end", () => resolve("closed"));
        socket.resume();
        socket.write(`GET http://${SITE}:${port}/x HTTP/1.1\r\nHost: ${SITE}:${port}\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
      });
    const url = `http://${SITE}:${port}/x`;
    expect(await ends()).toBe("closed");
    expect(g.wasCut(url)).toBe(false);
    g.resetWhenCut();
    expect(await ends()).toBe("ECONNRESET");
    // Kept until it is asked about, and by its own address only.
    expect(g.wasCut(`${url}/other`)).toBe(false);
    expect(g.wasCut(`${url}#part`)).toBe(true);
    expect(g.wasCut(url)).toBe(false);
  });

  it("keeps the latest of the answers that were cut off, and not every one of a long session", async () => {
    const port = await rawServer(CASES[2]![1], 1);
    _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    g.resetWhenCut();
    const url = (n: number): string => `http://${SITE}:${port}/${n}`;
    for (let n = 0; n <= 50; n++) await fetchViaGuard(g, url(n));
    expect([g.wasCut(url(0)), g.wasCut(url(1)), g.wasCut(url(50))]).toEqual([false, true, true]);
  });

  it("still passes a whole chunked answer on as complete", async () => {
    const port = await rawServer(
      "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nTrailer: X-T\r\n\r\n2\r\nok\r\n0\r\nX-T: fine\r\n\r\n",
    );
    _setDialForTests((address) => (address === SITE ? "127.0.0.1" : address));
    g = await startGuardProxy({ policy: policy() });
    const r = await fetchViaGuard(g, `http://${SITE}:${port}/x`);
    expect(r).toMatchObject({ kind: "complete", status: 200, body: "ok" });
  });
});
