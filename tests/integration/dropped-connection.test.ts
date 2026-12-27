/**
 * A site that closes the connection in the middle of a page ends the call
 * at once, not at its timeout. Real Chromium, through the network guard (as
 * an MCP tool call goes) and without it (as the command line goes).
 */
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { runWithNetGuard, closeScope } from "../../src/core/net-guard/scope.js";
import { policyFromEnv } from "../../src/core/net-guard/policy.js";
import { act } from "../../src/core/primitives/act.js";
import { see } from "../../src/core/primitives/see.js";

/** What the call's own work may add to the answer; the call's timeout is 30 s. */
const LIMIT_MS = 3_000;

const HTML = "<!doctype html><title>Half</title><h1>First half</h1>";

/** What the server does with a request before it closes the connection. */
const DROPS: Record<string, string> = {
  "/at-once": "",
  "/after-headers": `HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 5000\r\n\r\n`,
  "/half-a-body": `HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 5000\r\n\r\n${HTML}`,
  "/half-a-chunked-body": `HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ntransfer-encoding: chunked\r\n\r\n${HTML.length.toString(16)}\r\n${HTML}\r\n`,
};

let server: net.Server;
let tlsServer: net.Server;
let base: string;
let tlsBase: string;
let workspace: string;

async function listen(s: net.Server): Promise<number> {
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  return (s.address() as net.AddressInfo).port;
}

beforeAll(async () => {
  server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", (data) => {
      const target = /^GET (\S+)/.exec(data.toString("latin1"))?.[1] ?? "";
      if (target === "/framed") {
        const html = '<!doctype html><title>Whole</title><h1>Whole</h1><iframe src="/half-a-body"></iframe>';
        return void socket.end(`HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: ${html.length}\r\nconnection: close\r\n\r\n${html}`);
      }
      const answer = DROPS[target];
      if (answer === undefined) return void socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n");
      if (answer === "") return void socket.destroy();
      socket.write(answer, () => setTimeout(() => socket.destroy(), 50));
    });
  });
  // Reads the start of the TLS handshake, then closes.
  tlsServer = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => socket.destroy());
  });
  base = `http://127.0.0.1:${await listen(server)}`;
  tlsBase = `https://127.0.0.1:${await listen(tlsServer)}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "dropped-connection-"));
  // The first launch of a run is slower; it is not what is measured here.
  await see({ url: `${base}/none`, artifactsRoot: workspace, cache: false });
}, 60_000);

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => tlsServer.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true });
});

async function timed<T>(work: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = Date.now();
  const result = await work();
  return { result, ms: Date.now() - started };
}

/** As an MCP call runs a tool: every connection goes through the guard's proxy. */
async function guarded<T>(work: () => Promise<T>): Promise<T> {
  const guard = runWithNetGuard(policyFromEnv(), work);
  try {
    return await guard.result;
  } finally {
    await closeScope(guard.scope);
  }
}

for (const [how, run] of [
  ["through the network guard", guarded],
  ["without the guard", <T>(work: () => Promise<T>) => work()],
] as const) {
  describe(`a site that drops the connection, ${how}`, () => {
    for (const target of Object.keys(DROPS)) {
      it(`see ${target}`, async () => {
        const { result, ms } = await timed(() =>
          run(() => see({ url: `${base}${target}`, artifactsRoot: workspace, timeoutMs: 30_000, cache: false })),
        );
        expect(result.status).toBe("error");
        expect(result.error).toMatch(target.startsWith("/half") ? /closed the connection in the middle of the page/ : /^Could not open /);
        expect(ms).toBeLessThan(LIMIT_MS);
      }, 60_000);
    }

    it("see an https address that closes during the handshake", async () => {
      const { result, ms } = await timed(() =>
        run(() => see({ url: tlsBase, artifactsRoot: workspace, timeoutMs: 30_000, cache: false })),
      );
      expect(result.status).toBe("error");
      expect(ms).toBeLessThan(LIMIT_MS);
    }, 60_000);

    it("a whole page with a frame whose connection drops still opens", async () => {
      const { result } = await timed(() =>
        run(() => see({ url: `${base}/framed`, artifactsRoot: workspace, timeoutMs: 30_000, cache: false })),
      );
      expect(result.status).toBe("ok");
      expect(result.title).toBe("Whole");
    }, 60_000);

    it("act: a goto step", async () => {
      const { result } = await timed(() =>
        run(() =>
          act({ url: `${base}/framed`, steps: [{ type: "goto", url: `${base}/half-a-body` }], artifactsRoot: workspace, timeoutMs: 30_000 }),
        ),
      );
      expect(result.status).toBe("error");
      expect(result.steps[0]!.error).toMatch(/closed the connection in the middle of the page/);
      expect(result.steps[0]!.duration_ms).toBeLessThan(LIMIT_MS);
    }, 60_000);
  });
}
