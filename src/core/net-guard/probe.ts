/**
 * Ask an address for its answer through the current guard, as the browser
 * would open it, following redirects.
 *
 * Node's `fetch` cannot be sent through a proxy and follows redirects by
 * itself, so a check made with it could be redirected to an address the
 * guard refuses. Here every hop goes through a guard proxy, which judges it
 * and connects to the address it judged.
 */
import * as http from "node:http";
import type { Socket } from "node:net";
import * as tls from "node:tls";

import { NO_ANSWER_HEADER, UNRESOLVED_HEADER, type GuardProxy } from "./proxy.js";
import { currentNetGuard, refusedBy, startScopedGuardProxy } from "./scope.js";
import { refusalText } from "./run-guard.js";

export interface ProbeOptions {
  headers: Record<string, string>;
  /** For the whole probe, redirects included. */
  timeoutMs: number;
}

/** The final answer's status, or why the guard refused an address on the way. */
export type ProbeAnswer = { status: number } | { refused: string };

/** As many as browsers and `fetch` follow. */
const MAX_REDIRECTS = 20;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** What the browser says about a page the user asked for, which the guard's rules for this machine read. */
const NAVIGATION = { "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
}

/** Probe `url` through the current guard scope. Rejects when no answer came, as `fetch` does. */
export async function probeThroughGuard(url: string, opts: ProbeOptions): Promise<ProbeAnswer> {
  const scope = currentNetGuard();
  const guard = await startScopedGuardProxy();
  if (!scope || !guard) throw new Error("no network guard to probe through");
  const stop = AbortSignal.timeout(opts.timeoutMs);
  try {
    guard.beginChain(url);
    let at = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let answer: Answer;
      try {
        answer = await ask(guard, at, { ...opts.headers, ...NAVIGATION }, stop);
      } catch (err) {
        const refused = refusedBy(scope, at.href);
        if (refused) return { refused: refusalText(refused) };
        if (stop.aborted) throw new Error(`${at.host} did not answer within ${Math.round(opts.timeoutMs / 1000)} s`, { cause: err });
        throw err;
      }
      const refused = answer.headers["x-pixelcheck-blocked"] !== undefined ? refusedBy(scope, at.href) : undefined;
      if (refused) return { refused: refusalText(refused) };
      const location = answer.headers.location;
      if (!REDIRECTS.has(answer.status) || !location) return { status: answer.status };
      const next = new URL(location, at);
      if (next.protocol !== "http:" && next.protocol !== "https:") return { status: answer.status };
      at = next;
    }
    throw new Error(`${new URL(url).host} redirected more than ${MAX_REDIRECTS} times`);
  } finally {
    await guard.close();
  }
}

/** One request through the guard proxy: in plain form for http, inside a tunnel for https. */
async function ask(guard: GuardProxy, url: URL, headers: Record<string, string>, signal: AbortSignal): Promise<Answer> {
  const at = new URL(guard.proxy.server);
  const proxy = {
    host: at.hostname,
    port: Number(at.port),
    agent: false as const,
    signal,
  };
  const login = {
    "proxy-authorization": `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`,
  };
  const path = `${url.pathname}${url.search}`;
  if (url.protocol === "http:") {
    const answer = await answered(
      http.request({ ...proxy, path: `${url.origin}${path}`, headers: { ...headers, host: url.host, ...login } }),
    );
    // The guard's own answers: nothing came from the site.
    if (answer.headers[UNRESOLVED_HEADER] !== undefined) throw new Error(`the name ${url.hostname} did not resolve`);
    const why = answer.headers[NO_ANSWER_HEADER];
    if (why !== undefined) throw new Error(`${url.host} ${String(why)}`);
    if (answer.headers["x-pixelcheck-failed"] !== undefined) throw new Error(`the proxy did not carry the request to ${url.host}`);
    return answer;
  }
  const socket = await tunnel(
    http.request({ ...proxy, method: "CONNECT", path: `${url.hostname}:${url.port || 443}`, headers: login }),
    url,
  );
  const secured = tls.connect({ socket, ...(isName(url.hostname) ? { servername: url.hostname } : { host: url.hostname.replace(/^\[|\]$/g, "") }) });
  try {
    await new Promise<void>((resolve, reject) => {
      secured.once("secureConnect", resolve);
      secured.once("error", reject);
      secured.once("close", () => reject(new Error(`${url.host} closed the connection`)));
      signal.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
    });
    return await answered(
      http.request({ createConnection: () => secured, path, headers: { ...headers, host: url.host, connection: "close" }, signal }),
    );
  } finally {
    secured.on("error", () => undefined);
    secured.destroy();
  }
}

function isName(hostname: string): boolean {
  return !hostname.startsWith("[") && !/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

/** The status and headers of a request's answer, whose body is not read. */
function answered(req: http.ClientRequest): Promise<Answer> {
  return new Promise((resolve, reject) => {
    req.once("response", (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers });
      res.on("error", () => undefined);
      res.destroy();
    });
    req.on("error", reject);
    req.end();
  });
}

function tunnel(req: http.ClientRequest, url: URL): Promise<Socket> {
  return new Promise((resolve, reject) => {
    req.once("connect", (res, socket) => {
      if (res.statusCode === 200) {
        resolve(socket as Socket);
        return;
      }
      socket.destroy();
      reject(new Error(`could not connect to ${url.host}`));
    });
    req.on("error", reject);
    req.end();
  });
}
