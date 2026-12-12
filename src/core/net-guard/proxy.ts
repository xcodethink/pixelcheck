/**
 * The network guard: an HTTP proxy inside the PixelCheck process that a
 * browser context sends every request through, so a page cannot reach an
 * address PixelCheck would refuse to open.
 *
 * Checking the URL a tool is given is not enough. The page it loads can
 * redirect, embed an iframe, load an image, open a WebSocket or register a
 * Service Worker, and any of those can point at the machine's other
 * services or the cloud metadata endpoint. `context.route` sees neither a
 * redirect's target nor a WebSocket, so the check sits in a proxy, which
 * sees every connection before it is made.
 *
 * - Listens on 127.0.0.1 only, on a random port, and asks for a user name
 *   and password made up for this proxy, so another process on the machine
 *   cannot use it as an open relay (or borrow the upstream proxy's login).
 * - Judges each target with `judgeHost` and connects to the address it
 *   judged, so DNS cannot answer differently between check and connection.
 * - Forwards through the proxy named by HTTPS_PROXY / HTTP_PROXY (or a
 *   persona's proxy), honouring NO_PROXY; loopback is always reached
 *   directly. Only an http:// upstream can be chained; any other scheme
 *   fails the launch with a message saying so, rather than quietly going
 *   around the user's proxy.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";

import { classifyHost, type HostClass } from "../url-guard.js";
import { hostOf, judgeHost } from "./judge.js";
import { bypassesUpstream, type NetGuardPolicy } from "./policy.js";

export interface BlockedRequest {
  /** `http://host/path` for plain HTTP, `host:port` for a tunnel (https, wss, ws). */
  target: string;
  cls: HostClass;
  /** The address the name resolved to, when that is what was refused. */
  address?: string;
}

export interface GuardProxy {
  /** For Playwright's `proxy` option. */
  proxy: { server: string; username: string; password: string };
  /** Requests refused so far, oldest first. */
  readonly blocked: readonly BlockedRequest[];
  /** Stop listening and drop every open connection. Never throws. */
  close(): Promise<void>;
}

export interface GuardProxyOptions {
  policy: NetGuardPolicy;
  /** Forward through this proxy instead of the environment's (a persona's proxy). */
  upstream?: URL;
  onBlock?: (blocked: BlockedRequest) => void;
}

/** How a refused class reads in a 403 and in the reply's notice. */
export const CLASS_TEXT: Record<HostClass, string> = {
  metadata: "a cloud metadata endpoint",
  loopback: "this machine (loopback)",
  unspecified: "an address of this machine",
  private: "a private network address",
  "link-local": "a link-local address",
  shared: "a carrier-grade NAT or VPN address",
};

const CONNECT_TIMEOUT_MS = 30_000;

const REQUEST_HOP_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const RESPONSE_HOP_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "proxy-authenticate"]);

export class UnsupportedUpstreamError extends Error {
  constructor(upstream: URL) {
    super(
      `PixelCheck's network guard can forward only through an http:// proxy, and the proxy set ` +
        `for this run uses ${upstream.protocol}//. Set HTTPS_PROXY / HTTP_PROXY (or the persona's ` +
        `proxy) to an http:// proxy address, then retry.`,
    );
    this.name = "UnsupportedUpstreamError";
  }
}

function basicAuth(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

function upstreamAuth(up: URL): Record<string, string> {
  if (!up.username) return {};
  return {
    "proxy-authorization": basicAuth(decodeURIComponent(up.username), decodeURIComponent(up.password)),
  };
}

function upstreamHost(up: URL): { host: string; port: number } {
  return { host: up.hostname.replace(/^\[|\]$/g, ""), port: Number(up.port || 80) };
}

/** Open a tunnel to `target` (`host:port`) through an http:// proxy. */
function tunnelVia(up: URL, target: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      ...upstreamHost(up),
      method: "CONNECT",
      path: target,
      headers: { host: target, ...upstreamAuth(up) },
      agent: false,
    });
    const timer = setTimeout(() => req.destroy(new Error("the upstream proxy did not answer")), CONNECT_TIMEOUT_MS);
    req.once("connect", (res, socket, head) => {
      clearTimeout(timer);
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`the upstream proxy answered ${res.statusCode}`));
        return;
      }
      if (head.length > 0) socket.unshift(head);
      resolve(socket);
    });
    req.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end();
  });
}

function connectDirect(address: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: address, port });
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => socket.destroy(new Error("connection timed out")));
    socket.once("connect", () => {
      socket.setTimeout(0);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/** Start a guard proxy for one browser context. */
export async function startGuardProxy(opts: GuardProxyOptions): Promise<GuardProxy> {
  const { policy } = opts;
  for (const up of [opts.upstream, policy.upstream.https, policy.upstream.http]) {
    if (up && up.protocol !== "http:") throw new UnsupportedUpstreamError(up);
  }

  const username = `pc-${randomBytes(6).toString("hex")}`;
  const password = randomBytes(18).toString("base64url");
  const expected = Buffer.from(basicAuth(username, password));
  const authorized = (req: http.IncomingMessage): boolean => {
    const got = Buffer.from(String(req.headers["proxy-authorization"] ?? ""));
    return got.length === expected.length && timingSafeEqual(got, expected);
  };

  const blocked: BlockedRequest[] = [];
  const block = (entry: BlockedRequest): void => {
    blocked.push(entry);
    opts.onBlock?.(entry);
  };

  // Loopback is always reached directly: an upstream proxy cannot reach
  // this machine's own services, and Chromium itself never proxies loopback.
  const upstreamFor = (tunnel: boolean, host: string, port: number, address?: string): URL | undefined => {
    if (address !== undefined && classifyHost(hostOf(address)) === "loopback") return undefined;
    if (opts.upstream) return opts.upstream;
    const up = tunnel ? (policy.upstream.https ?? policy.upstream.http) : policy.upstream.http;
    if (!up || bypassesUpstream(policy.upstream.noProxy, host, port)) return undefined;
    return up;
  };

  const sockets = new Set<Duplex>();
  const track = (s: Duplex): void => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  };
  const agent = new http.Agent({ keepAlive: true });

  const server = http.createServer();
  server.on("connection", track);
  server.on("clientError", (_err, socket) => socket.destroy());

  // Plain HTTP, in absolute form: GET http://host/path.
  server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
    void (async () => {
      if (!authorized(req)) {
        res.writeHead(407, { "proxy-authenticate": 'Basic realm="pixelcheck"' }).end();
        return;
      }
      let url: URL;
      try {
        url = new URL(req.url ?? "");
      } catch {
        res.writeHead(400, { "content-type": "text/plain" }).end("This is a proxy; send an absolute URL.");
        return;
      }
      if (url.protocol !== "http:") {
        res.writeHead(400, { "content-type": "text/plain" }).end("Only http:// is proxied in plain form.");
        return;
      }
      const port = Number(url.port || 80);
      const verdict = await judgeHost(policy, url.hostname, port);
      if (!verdict.allow) {
        const target = `${url.origin}${url.pathname}`;
        block({ target, cls: verdict.cls, ...(verdict.address ? { address: verdict.address } : {}) });
        res
          .writeHead(403, { "content-type": "text/plain; charset=utf-8", "x-pixelcheck-blocked": verdict.cls })
          .end(`PixelCheck blocked this request: ${url.host} is ${CLASS_TEXT[verdict.cls]}.`);
        return;
      }
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!REQUEST_HOP_HEADERS.has(k) && v !== undefined) headers[k] = v;
      }
      const up = upstreamFor(false, url.hostname, port, verdict.address);
      let target: http.RequestOptions;
      if (up) {
        target = { ...upstreamHost(up), path: url.href, headers: { ...headers, ...upstreamAuth(up) }, agent: false };
      } else if (verdict.address) {
        target = { host: verdict.address, port, path: `${url.pathname}${url.search}`, headers, agent };
      } else {
        res.writeHead(502, { "content-type": "text/plain" }).end(`Could not resolve ${url.hostname}.`);
        return;
      }
      const out = http.request({ ...target, method: req.method, setHost: false }, (upRes) => {
        const back: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (!RESPONSE_HOP_HEADERS.has(k) && v !== undefined) back[k] = v;
        }
        res.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, back);
        upRes.pipe(res);
      });
      out.setTimeout(CONNECT_TIMEOUT_MS, () => out.destroy(new Error("timed out")));
      out.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        res.end();
      });
      req.pipe(out);
    })();
  });

  // Tunnels: https and wss, and ws, which Chromium also sends as CONNECT.
  server.on("connect", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    track(socket);
    socket.on("error", () => socket.destroy());
    void (async () => {
      if (!authorized(req)) {
        socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="pixelcheck"\r\n\r\n');
        return;
      }
      let url: URL;
      try {
        url = new URL(`https://${req.url ?? ""}`);
      } catch {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
      }
      const port = Number(url.port || 443);
      const target = `${url.hostname}:${port}`;
      const verdict = await judgeHost(policy, url.hostname, port);
      if (!verdict.allow) {
        block({ target, cls: verdict.cls, ...(verdict.address ? { address: verdict.address } : {}) });
        socket.end(`HTTP/1.1 403 Forbidden\r\nX-PixelCheck-Blocked: ${verdict.cls}\r\n\r\n`);
        return;
      }
      const up = upstreamFor(true, url.hostname, port, verdict.address);
      let remote: net.Socket;
      try {
        if (up) remote = await tunnelVia(up, target);
        else if (verdict.address) remote = await connectDirect(verdict.address, port);
        else throw new Error(`could not resolve ${url.hostname}`);
      } catch {
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        return;
      }
      if (socket.destroyed) {
        remote.destroy();
        return;
      }
      track(remote);
      remote.on("error", () => socket.destroy());
      socket.on("close", () => remote.destroy());
      remote.on("close", () => socket.destroy());
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    })();
  });

  // An upgrade sent to the proxy in plain form; Chromium tunnels WebSockets instead.
  server.on("upgrade", (_req, socket: Duplex) => {
    socket.end("HTTP/1.1 501 Not Implemented\r\n\r\n");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;

  let closing: Promise<void> | undefined;
  return {
    proxy: { server: `http://127.0.0.1:${port}`, username, password },
    blocked,
    close() {
      closing ??= new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) s.destroy();
        agent.destroy();
      });
      return closing;
    },
  };
}
