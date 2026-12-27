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
 *   directly. Through that proxy it opens a tunnel to the judged address
 *   (`CONNECT 203.0.113.5:443`, and `:80` for plain http), never to the
 *   name: a proxy given the name looks it up again and can get another
 *   answer, a private one. A name this machine cannot look up is not sent
 *   at all, unless PIXELCHECK_UPSTREAM_RESOLVES=1 hands the proxy names.
 *   An http:// and a socks5:// upstream can be chained. A request that
 *   would need another kind (https://, socks4://) is refused and recorded,
 *   never sent around the user's proxy; pages on this machine and NO_PROXY
 *   hosts, which do not use the upstream, still open. With
 *   PIXELCHECK_USE_SYSTEM_PROXY=1 and no proxy variable set, the upstream
 *   is the one of the system's network settings (system-proxy.ts). A request the
 *   upstream fails (it is down, or refuses) is recorded the same way, so
 *   the reply can name the proxy instead of blaming the address.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";

import { classifyHost, isExplicitLoopback, isLocalhostName, reachesThisMachine, type HostClass } from "./host-class.js";
import { PROXY_CHALLENGE } from "./challenge.js";
import { hostOf, judgeHost, type Verdict } from "./judge.js";
import { HostLookups } from "./lookups.js";
import { isOwnAddress } from "./own-addresses.js";
import { bypassesUpstream, chainable, isWritten, namesPort, UNREADABLE_PROXY_SCHEME, type NetGuardPolicy } from "./policy.js";
import { addGuardRecord, clipTarget, newGuardRecords } from "./records.js";
import { SeenRequests } from "./seen-requests.js";
import {
  after,
  connectThroughSocks5,
  REACH_PROXY_MS,
  Socks5Error,
  SOCKS5_ADDRESS_KIND,
  SOCKS5_NAME_NOT_ALLOWED,
  SOCKS5_NOT_ALLOWED,
} from "./socks5.js";
import { systemRoute, systemUpstream, SYSTEM_PROXY_SCHEME, type SystemRoute } from "./system-proxy.js";
import { withoutFragment } from "../without-fragment.js";

export interface BlockedRequest {
  /**
   * `http://host/path` for plain HTTP, `host:port` for a tunnel (https, wss,
   * ws); cut to 512 characters, marked with "…".
   */
  target: string;
  cls: HostClass;
  /** The address the name resolved to, when that is what was refused. */
  address?: string;
  /** The name led to a public address earlier in the call; only an entry naming `address` itself would open it. */
  rebound?: true;
}

/** A request the upstream proxy could not carry. */
export interface FailedRequest {
  /**
   * `http://host/path` for plain HTTP, `host:port` for a tunnel (https, wss,
   * ws); cut to 512 characters, marked with "…".
   */
  target: string;
  /** The upstream proxy as `scheme://host:port`, never with its login. */
  via: string;
  /** Where that proxy was set. */
  from: "environment" | "persona" | "system";
  /** The system's settings that name it, as a message says them, when `from` is `system`. */
  setIn?: string;
  /** What went wrong, completing "the proxy <via> …". */
  reason: string;
}

export interface GuardProxy {
  /**
   * For Playwright's `proxy` option. `bypass` subtracts Chromium's built-in
   * loopback bypass, so this machine's addresses go through the guard too.
   * Playwright adds the same rule itself, but not when
   * PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK is set.
   */
  proxy: { server: string; username: string; password: string; bypass: string };
  /**
   * Start a new chain at a URL the caller gave explicitly (a tool's `url`,
   * an `act` goto step, a scenario's visit). Until the next one, a
   * navigation that is not the page's own may return to this loopback
   * origin, and to no other.
   */
  beginChain(url: string): void;
  /**
   * From now on reset the connection to the browser, instead of closing it,
   * when a site's answer stops before its end, and keep its address for
   * `wasCut`. WebKit takes a chunked answer from a proxy for whole when the
   * connection is only closed, and on Windows also when it is reset.
   */
  resetWhenCut(): void;
  /** Whether the answer to `url` stopped before its end since this was last asked. */
  wasCut(url: string): boolean;
  /** For a run: the browser's own account of its requests, which whoever opens the context has to feed (seen-requests.ts). */
  readonly seen?: SeenRequests;
  /** Requests refused so far, oldest first: the first 50, and the rest only counted (records.ts). */
  readonly blocked: readonly BlockedRequest[];
  /** Requests the upstream proxy could not carry so far, oldest first: the first 50, and the rest only counted. */
  readonly failed: readonly FailedRequest[];
  /** Stop listening and drop every open connection. Never throws. */
  close(): Promise<void>;
}

export interface GuardProxyOptions {
  policy: NetGuardPolicy;
  /** Forward through this proxy instead of the environment's (a persona's proxy). */
  upstream?: URL;
  /**
   * Names that led to a public address earlier in the call, shared by every
   * guard the call starts (see `judgeHost`); a guard started without one
   * keeps its own.
   */
  publicNames?: Set<string>;
  /** Hosts the user wrote for a run that led to this machine during it, shared the same way: their pages count as pages of this machine. */
  localNames?: Set<string>;
  /** The call's name lookups, shared the same way (lookups.ts). */
  lookups?: HostLookups;
  onBlock?: (blocked: BlockedRequest) => void;
  onFail?: (failed: FailedRequest) => void;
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
/** How long a plain request may sit idle; tests shorten it. */
let requestTimeoutMs = CONNECT_TIMEOUT_MS;
export function _setRequestTimeoutForTests(ms: number | null): void {
  requestTimeoutMs = ms ?? CONNECT_TIMEOUT_MS;
}

let dialOverride: ((address: string) => string) | null = null;
/**
 * Tests serve a public address from this machine: the guard judges the
 * address the test resolver gave, and dials what this returns for it.
 * Production code never sets this.
 */
export function _setDialForTests(fn: ((address: string) => string) | null): void {
  dialOverride = fn;
}
function dial(address: string): string {
  return dialOverride ? dialOverride(address) : address;
}
/** How long, and how many bytes, a loopback tunnel may take to show what it carries. */
const PEEK_TIMEOUT_MS = 10_000;
const PEEK_MAX_BYTES = 16 * 1024;

type Headers = Record<string, string | string[] | undefined>;

function header(headers: Headers, name: string): string {
  const v = headers[name];
  return (Array.isArray(v) ? v[0] : v) ?? "";
}

/**
 * `host` for a connection. `localhost` is two addresses, and Node leaves the
 * first after 250 ms. A process that was busy for that long has not looked
 * whether the connection was made, so it would drop one that this machine
 * had accepted and find nothing at the other address. Nothing here is slow
 * to refuse, so waiting longer costs nothing when the first is the wrong one.
 */
function reach(host: string): { host: string; autoSelectFamilyAttemptTimeout?: number } {
  return host === "localhost" ? { host, autoSelectFamilyAttemptTimeout: CONNECT_TIMEOUT_MS } : { host };
}

/** Where to connect: an address, and a name's other allowed addresses to try after it. */
interface Destination {
  address: string;
  more?: readonly string[];
}

/** How long a name's address may take to answer before the next one is tried. */
const NEXT_ADDRESS_AFTER_MS = 2_000;

/** How many answers that were cut off are kept: a page is asked about as soon as it has opened. */
const MAX_CUTS = 50;

/**
 * Connection options for `to`: a name with several addresses is tried at
 * each in turn, since a server may listen on only one of them, or only one
 * of them may be reachable from here.
 */
function reachAny(to: Destination): net.TcpNetConnectOpts | { host: string; autoSelectFamilyAttemptTimeout?: number } {
  if (!to.more || to.more.length === 0) return reach(dial(to.address));
  const all = [to.address, ...to.more].map((a) => {
    const address = dial(a);
    return { address, family: address.includes(":") ? 6 : 4 };
  });
  return {
    // Not one address, so that `lookup` is asked, and different for each set
    // of addresses, so that they do not share pooled connections.
    host: all.map((a) => a.address).join(","),
    lookup: (_host: string, options: { all?: boolean }, answer: (err: null, address: unknown, family?: number) => void) => {
      if (options.all) answer(null, all);
      else answer(null, all[0]!.address, all[0]!.family);
    },
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: NEXT_ADDRESS_AFTER_MS,
  } as unknown as net.TcpNetConnectOpts;
}

/** Where to connect for an explicit loopback host: Node picks IPv4 or IPv6 for `localhost`. */
function loopbackAddress(host: string): string {
  return host.startsWith("[") ? host.slice(1, -1) : host;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const { origin } = new URL(a);
    return origin !== "null" && origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Whether the request's Origin header names a page on this machine: an
 * explicit loopback host, a `*.localhost` name (the browser sends those to
 * this machine without asking DNS, so a page there was served from here,
 * and it counts `app.localhost` cross-site to `localhost`), or a host
 * `alsoLocal` says is one: a name an entry opened, or one a run's user
 * wrote. The browser sets it; a page cannot.
 */
function originIsLoopback(headers: Headers, alsoLocal: (origin: string) => boolean): boolean {
  try {
    const origin = new URL(header(headers, "origin")).hostname;
    return isExplicitLoopback(origin) || isLocalhostName(origin) || alsoLocal(origin);
  } catch {
    return false;
  }
}

/** The request line and headers at the start of a plain tunnel, or null when there are none yet. */
function parseHead(buf: Buffer): Headers | null {
  const text = buf.toString("latin1");
  const end = text.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const headers: Headers = {};
  for (const line of text.slice(0, end).split("\r\n").slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return headers;
}

/**
 * Read the first bytes a client sends into a tunnel: enough to tell TLS
 * (first byte 0x16) from a plain request head. Null when the client went
 * away, took too long or sent too much without finishing its head.
 */
function peek(socket: Duplex, head: Buffer): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let buf = head;
    const done = (value: Buffer | null): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("close", onClose);
      socket.pause();
      resolve(value);
    };
    const ready = (): boolean => buf.length > 0 && (buf[0] === 0x16 || parseHead(buf) !== null);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      if (ready()) done(buf);
      else if (buf.length > PEEK_MAX_BYTES) done(null);
    };
    const onClose = (): void => done(null);
    const timer = setTimeout(() => done(null), PEEK_TIMEOUT_MS);
    if (ready()) {
      done(buf);
      return;
    }
    socket.on("data", onData);
    socket.once("close", onClose);
    socket.resume();
  });
}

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

/** The reason recorded for an upstream the guard cannot chain. */
export const UNSUPPORTED_UPSTREAM = "is neither an http:// nor a socks5:// proxy, the kinds the network guard can forward through";

/** The reason recorded for a proxy variable whose value is not an address; the variable stands in for the proxy. */
export const UNREADABLE_UPSTREAM = "is set to something that is not a proxy address, and the network guard does not go around it";

/** How to mend a proxy variable that held no address. */
export const UNREADABLE_UPSTREAM_FIX =
  "Set it to an http:// or socks5:// proxy, such as http://proxy.example:8080, or leave it empty, in the PixelCheck MCP server's environment and restart the server.";

/** The header on the guard's answer for a plain request to a name that did not resolve; the navigation reads it. */
export const UNRESOLVED_HEADER = "x-pixelcheck-unresolved";

/**
 * The header on the guard's own 502 for a plain request the site did not
 * answer: the guard could not connect to it, it closed the connection or
 * did not answer in time, or what it sent could not be passed on. Its
 * value completes "<host> …". The guard drops a site's own copy, so the
 * navigation can fail on it instead of reading the 502 as the page.
 */
export const NO_ANSWER_HEADER = "x-pixelcheck-no-answer";

/** The headers on the guard's own answers, which the navigation reads; a site's own copy is dropped. */
const GUARD_HEADERS: ReadonlySet<string> = new Set([
  "x-pixelcheck-blocked",
  "x-pixelcheck-failed",
  UNRESOLVED_HEADER,
  NO_ANSWER_HEADER,
]);

/** A reason as a header value: printable ASCII only, and short. */
function headerSafe(reason: string): string {
  const printable = reason.replace(/[^\x20-\x7e]/g, "?");
  return printable.length <= 200 ? printable : `${printable.slice(0, 199)}?`;
}

/** Why the guard cannot chain `up`: another kind of proxy, or a variable that held no address at all. */
function unchainableReason(up: URL): string {
  return up.protocol === UNREADABLE_PROXY_SCHEME ? UNREADABLE_UPSTREAM : UNSUPPORTED_UPSTREAM;
}

/** The reason recorded for a name the guard would have had to hand the upstream unchecked. */
export const UNRESOLVED_HERE =
  "was not asked, because this machine could not look the name up and the network guard sends the proxy only addresses it has checked";

/** How to have the upstream fetch by name, for the notice and the error that follow a refusal it caused. */
export const UPSTREAM_RESOLVES_HINT =
  "To have the proxy look names up itself, set PIXELCHECK_UPSTREAM_RESOLVES=1 in the PixelCheck MCP server's environment and restart it; the proxy must then refuse private and local addresses itself, since the guard no longer sees where a name leads.";

/**
 * What to do when this machine could not look a name up and the guard did
 * not ask the proxy. The name may simply not exist, so sending names to the
 * proxy is offered only for a name that exists where the proxy is.
 */
export const UNRESOLVED_HERE_FIX =
  "The name may not exist: check the spelling, or retry if DNS was down. If it exists and only the proxy can look it up, such as a host on the proxy's own network, let the proxy look names up. " +
  UPSTREAM_RESOLVES_HINT;

/** The reason recorded when the upstream, fetching a plain page by name, answers 407. */
export const BY_NAME_407 = "answered 407 instead of fetching the page";

/**
 * Added to the reason when the upstream, fetching a plain page by name
 * (PIXELCHECK_UPSTREAM_RESOLVES=1), stopped answering or closed the
 * connection after it was asked. The proxy fetches the page itself, so the
 * site may be what stopped answering.
 */
export const WHILE_FETCHING = " while fetching the page";

/** Reasons that, while the upstream fetches a page by name, can be the site's doing as well as the proxy's. */
const MAYBE_THE_SITE: ReadonlySet<string> = new Set(["did not answer", "closed the connection"]);

/** Whether a failure came while the upstream fetched a plain page by name, where the site may be the cause. */
export function fetchedByName(reason: string): boolean {
  return reason === BY_NAME_407 || reason.endsWith(WHILE_FETCHING);
}

/** What to do when a failure while the upstream fetched a page by name may be the site's. */
export const FETCHED_BY_NAME_FIX =
  "With PIXELCHECK_UPSTREAM_RESOLVES=1 the proxy fetches the page itself, so this may come from the site rather than the proxy: a 407 can be the site's own answer passed on, and a site that stops answering looks the same as a proxy that does. Open the page without the proxy to tell which; if it is the proxy, check that it is running, reachable from this machine, and given a login if it asks for one.";

/** Whether a failure is the upstream turning down a tunnel to an address (it may take names only, or only port 443). */
export function refusedTunnel(reason: string): boolean {
  if (reason === SOCKS5_NOT_ALLOWED || reason === SOCKS5_ADDRESS_KIND) return true;
  return /^answered (?!407)\d{3} instead of connecting$/.test(reason);
}

/** Whether a failure is the upstream turning down a tunnel to a name it was given (PIXELCHECK_UPSTREAM_RESOLVES=1). */
export function refusedByName(reason: string): boolean {
  if (reason === SOCKS5_NAME_NOT_ALLOWED) return true;
  return /^answered (?!407)\d{3} instead of connecting to this name$/.test(reason);
}

/** What to do when the upstream, given the name, turned the tunnel down: the flag is already on. */
export const REFUSED_BY_NAME_FIX =
  "The proxy was given the name, as PIXELCHECK_UPSTREAM_RESOLVES=1 asks, and turned the tunnel down; check that its rules let this host and port through.";

/** Stand-ins for a proxy without a usable address: their path says where it is set. */
const NAMED_BY_PLACE: ReadonlySet<string> = new Set([UNREADABLE_PROXY_SCHEME, SYSTEM_PROXY_SCHEME]);

/** The upstream as the reply names it: scheme, host and port, never the login. */
function shownUpstream(up: URL): string {
  if (NAMED_BY_PLACE.has(up.protocol)) return `in ${up.pathname}`;
  return `${up.protocol}//${up.host}`;
}

/**
 * The body of the guard's 502 when the upstream proxy could not carry a
 * request. The page under test can read this body, so it does not give the
 * proxy's address; the record `fail` keeps for the reply does. A variable
 * that held no address is named, since its name says nothing about where
 * the proxy is. An error `upstreamReason` has no words for carries Node's
 * own message, which can give the proxy's address and port
 * (`connect EHOSTUNREACH 10.0.0.5:3128`), so the page is told only that the
 * proxy failed.
 */
function upstreamFailedPage(host: string, up: URL, reason: string): string {
  const which = NAMED_BY_PLACE.has(up.protocol) ? `the proxy in ${up.pathname}` : "the proxy";
  const said = reason.startsWith("failed: ") ? "failed" : reason;
  return `PixelCheck could not reach ${host}: ${which} ${said}.`;
}

/** Why the upstream could not carry a request, completing "the proxy <via> …". */
function upstreamReason(err: unknown): string {
  if (err instanceof Socks5Error) return err.message;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ECONNREFUSED") return "refused the connection: nothing is listening there";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "could not be found: its host name does not resolve";
  if (code === "ECONNRESET" || code === "EPIPE") return "closed the connection";
  if (code === "ETIMEDOUT") return "did not answer";
  const message = err instanceof Error ? err.message : String(err);
  const answered = /^the upstream proxy answered (\d{3})$/.exec(message);
  if (answered) return `answered ${answered[1]} instead of connecting`;
  if (/did not answer|timed out/.test(message)) return "did not answer";
  return `failed: ${message}`;
}

/**
 * Why a plain request the upstream fetches by name failed. Once the guard
 * has reached the proxy, a stall or a closed connection may be the site's:
 * the proxy was fetching the page. Before that (a connection to the proxy
 * that timed out), it is the proxy's own failure.
 */
export function byNameFailure(err: unknown, reachedProxy: boolean): string {
  const reason = upstreamReason(err);
  return reachedProxy && MAYBE_THE_SITE.has(reason) ? `${reason}${WHILE_FETCHING}` : reason;
}

/**
 * Calls `reached` once `socket` is connected: at once for a pooled
 * connection, on its connect event for a new one. A socket whose
 * connection already failed is not connecting either, and never was.
 */
export function whenConnected(socket: Pick<net.Socket, "connecting" | "destroyed" | "once">, reached: () => void): void {
  if (socket.connecting) socket.once("connect", reached);
  else if (!socket.destroyed) reached();
}

/** A reset on a pooled connection: what a site that closed it while idle gives the next request. */
function staleSocket(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === "ECONNRESET" || code === "EPIPE";
}

function basicAuth(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}

/**
 * A login in the proxy URL is percent-decoded; a stray `%` that does not
 * decode is sent as written, so the proxy answers it rather than the
 * request waiting on an error nobody handles.
 */
function decodeLogin(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function upstreamAuth(up: URL): Record<string, string> {
  if (!up.username) return {};
  return {
    "proxy-authorization": basicAuth(decodeLogin(up.username), decodeLogin(up.password)),
  };
}

/** The characters Node lets a reason phrase carry when it writes one. */
const WRITABLE_REASON = /^[\t\x20-\x7e\x80-\xff]*$/;

function upstreamHost(up: URL): { host: string; port: number; autoSelectFamilyAttemptTimeout?: number } {
  return { ...reach(up.hostname.replace(/^\[|\]$/g, "")), port: Number(up.port || (up.protocol === "socks5:" ? 1080 : 80)) };
}

/**
 * Open a tunnel through `up` to a judged address, or to a name that `up` is
 * to look up. `more` are the site's other judged addresses.
 */
function tunnelVia(up: URL, to: { host: string; port: number; more?: readonly string[] }): Promise<net.Socket> {
  if (up.protocol !== "socks5:") return httpTunnel(up, `${to.host}:${to.port}`);
  const login = up.username ? { user: decodeLogin(up.username), pass: decodeLogin(up.password) } : undefined;
  return connectThroughSocks5(upstreamHost(up), login, to, CONNECT_TIMEOUT_MS);
}

/** Open a tunnel to `target` (`host:port`) through an http:// proxy. */
function httpTunnel(up: URL, target: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      ...upstreamHost(up),
      method: "CONNECT",
      path: target,
      headers: { host: target, ...upstreamAuth(up) },
      agent: false,
    });
    const noAnswer = (): unknown => req.destroy(new Error("the upstream proxy did not answer"));
    const timer = setTimeout(noAnswer, CONNECT_TIMEOUT_MS);
    // Reaching the proxy does not depend on the site: a proxy that is gone
    // is named soon, not when the page's own time limit has passed.
    const reached = after(REACH_PROXY_MS, noAnswer);
    req.once("socket", (socket) => whenConnected(socket, reached));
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
      reached();
      reject(err);
    });
    req.end();
  });
}

function connectDirect(to: Destination, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ ...reachAny(to), port });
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
  const publicNames = opts.publicNames ?? new Set<string>();
  const lookups = opts.lookups ?? new HostLookups();
  const localNames = opts.localNames ?? new Set<string>();
  const { https, http: plain } = policy.upstream;
  /** The system's own proxy settings, when the user asked for them and set no proxy variable. */
  const system: SystemRoute | undefined =
    policy.useSystemProxy && !opts.upstream && !https && !plain ? await systemRoute() : undefined;
  /** Judge a request, and note a written host that led to this machine. */
  const judge = async (host: string, port: number): Promise<Verdict> => {
    const verdict = await judgeHost(policy, host, port, publicNames, lookups);
    if (verdict.allow && verdict.address !== undefined && isWritten(policy, host, port)) {
      const cls = verdict.address === "localhost" ? "loopback" : classifyHost(hostOf(verdict.address));
      if ((cls !== null && reachesThisMachine(cls)) || isOwnAddress(verdict.address)) localNames.add(host.toLowerCase());
    }
    return verdict;
  };

  const username = `pc-${randomBytes(6).toString("hex")}`;
  const password = randomBytes(18).toString("base64url");
  const expected = Buffer.from(basicAuth(username, password));
  const authorized = (req: http.IncomingMessage): boolean => {
    const got = Buffer.from(String(req.headers["proxy-authorization"] ?? ""));
    return got.length === expected.length && timingSafeEqual(got, expected);
  };

  const blocked = newGuardRecords<BlockedRequest>();
  const failed = newGuardRecords<FailedRequest>();

  /** The answers that were cut off, when they are kept; the latest last. */
  let cuts: Set<string> | undefined;

  // Loopback origins ("scheme:port") the caller gave in the current chain.
  // localhost, 127.0.0.0/8 and [::1] count as the same host.
  let chain = new Set<string>();
  // The places on this machine where a top-level navigation was refused in
  // the current chain. What the browser shows there is its own page or the
  // refusal, not one of theirs.
  let notOpened = new Set<string>();
  const placeOf = (scheme: "http" | "https", host: string, port: number): string =>
    `${scheme}:${isExplicitLoopback(host) ? "" : host.toLowerCase()}:${port}`;
  const beginChain = (raw: string): void => {
    chain = new Set();
    notOpened = new Set();
    seen?.forgetTunnels();
    try {
      const u = new URL(raw);
      if (isExplicitLoopback(u.hostname)) {
        chain.add(`${u.protocol.slice(0, -1)}:${u.port || (u.protocol === "https:" ? "443" : "80")}`);
      }
    } catch {
      // Not a URL: the chain stays empty.
    }
  };

  /** Whether a run's page at `host` was served from this machine. */
  const servedHere = (host: string): boolean =>
    isExplicitLoopback(host) ||
    isLocalhostName(host) ||
    isOwnAddress(host) ||
    (localNames.has(host.toLowerCase()) && !publicNames.has(host.toLowerCase().replace(/\.+$/, "")));
  const seen = policy.run ? new SeenRequests(servedHere) : undefined;

  /**
   * The other hosts whose pages may call `host:port` as pages of this
   * machine: `host` itself when an entry names it with this port (a page at
   * `lvh.me:3000` calling `lvh.me:4000`), and the hosts the user wrote for
   * a run that led here.
   */
  const localOrigin =
    (host: string, port: number) =>
    (origin: string): boolean =>
      (policy.run === true && servedHere(origin)) || (origin === host.toLowerCase() && namesPort(policy.allowHosts, host, port));

  /**
   * A plain request to an explicit loopback host. The page's own requests
   * (Sec-Fetch-Site same-origin or same-site) pass, and so does a request
   * whose Origin is an explicit loopback host: a page on this machine under
   * another spelling (localhost calling 127.0.0.1), which a page elsewhere
   * cannot claim. A top-level navigation that is not the page's own (none or
   * cross-site) passes only back to a loopback origin the caller gave in
   * this chain. Anything else is refused.
   *
   * Only what a page in WebKit waits for (a synchronous XMLHttpRequest)
   * comes to these hosts without Fetch Metadata. A page of this machine asks
   * when its Origin says so, or, where it has none, when its Referer is on
   * the very site it asks. The browser writes both, and an Origin of "null"
   * when another site sent the request on.
   *
   * A request of the same origin as an address that was refused is not the
   * page's own: Firefox shows the refusal at that address, and asks it for
   * an icon.
   */
  const loopbackRequestAllowed = (headers: Headers, scheme: "http" | "https", host: string, port: number): boolean => {
    const site = header(headers, "sec-fetch-site");
    const place = placeOf(scheme, host, port);
    const waitedFor = site === "" && isExplicitLoopback(host);
    const own = waitedFor && sameOrigin(header(headers, "origin") || header(headers, "referer"), `${scheme}://${host}:${port}`);
    if (site === "same-origin" || own) return !notOpened.has(place);
    if (site === "same-site") return true;
    if ((site === "cross-site" || waitedFor) && originIsLoopback(headers, localOrigin(host, port))) return true;
    // Over plain http to a name, or to this machine's network address, the
    // browser sends no Fetch Metadata; the Origin alone says it for a run.
    if (site === "" && policy.run && originIsLoopback(headers, localOrigin(host, port))) return true;
    const topLevel = header(headers, "sec-fetch-mode") === "navigate" && header(headers, "sec-fetch-dest") === "document";
    if (!topLevel) return false;
    const opens = (site === "none" || site === "cross-site") && navigableBack(scheme, host, port);
    if (opens) notOpened.delete(place);
    else notOpened.add(place);
    return opens;
  };

  /**
   * A local port a navigation may come back to: one the caller gave in this
   * chain under localhost, 127.0.0.0/8 or [::1], or one a
   * PIXELCHECK_ALLOW_HOSTS entry names with its port (a sign-in callback to
   * a second local port). An entry under one of those three spellings counts
   * for all three; an entry under another name counts for that name only.
   * Such an entry lets navigations in; it does not open the port to other
   * requests from other sites. An entry without a port opens no port here.
   */
  const navigableBack = (scheme: "http" | "https", host: string, port: number): boolean =>
    (isExplicitLoopback(host) && chain.has(`${scheme}:${port}`)) ||
    policy.allowHosts.some(
      (r) => r.port === port && (isExplicitLoopback(r.host) ? isExplicitLoopback(host) : namesPort([r], host, port)),
    );

  /**
   * A run's plain request to this machine that {@link loopbackRequestAllowed}
   * refused, when the browser says a page here made it. One that names a page
   * elsewhere, in its Origin or its Referer, is refused without asking.
   */
  const pageHereAsks = async (method: string, url: URL, headers: Headers): Promise<boolean> => {
    if (!seen) return false;
    const origin = header(headers, "origin");
    if (origin !== "" && origin !== "null") return false;
    const referer = header(headers, "referer");
    if (referer !== "" && !originIsLoopback({ origin: referer }, servedHere)) return false;
    return seen.asksFor(method, url, header(headers, "sec-fetch-site"));
  };

  /**
   * What a page here opens belongs to what the user is testing: a run may
   * come back to it from a sign-in elsewhere, and a host that is not
   * localhost counts as one of this machine's from now on.
   */
  const openedFromHere = (scheme: "http" | "https", host: string, port: number, headers?: Headers): void => {
    if (!policy.run) return;
    localNames.add(host.toLowerCase());
    if (!headers || header(headers, "sec-fetch-dest") !== "document") return;
    chain.add(`${scheme}:${port}`);
    notOpened.delete(placeOf(scheme, host, port));
  };

  /** What a tunnel to this machine carries decides it: TLS by chain, or by what a run's pages here called; a WebSocket by its Origin. */
  const loopbackTunnelAllowed = async (first: Buffer, host: string, port: number): Promise<boolean> => {
    if (first[0] === 0x16) return navigableBack("https", host, port) || (seen !== undefined && (await seen.opensTunnel(host, port)));
    const headers = parseHead(first);
    if (!headers) return false;
    if (/^websocket$/i.test(header(headers, "upgrade"))) return originIsLoopback(headers, localOrigin(host, port));
    return loopbackRequestAllowed(headers, "http", host, port);
  };
  /**
   * Whether a refused request to this machine goes by the chain rules
   * instead: under localhost, 127.0.0.0/8 or [::1], or under a name an entry
   * gives with this port. The chain rules read Fetch Metadata, which the
   * browser sends to localhost and `*.localhost` but not to other names over
   * plain http, so another name that resolves to this machine (`lvh.me`, a
   * `.test` name in /etc/hosts) gets through only in a tunnel (https, wss,
   * ws), where TLS goes by the entry and a WebSocket by its Origin. 0.0.0.0
   * and [::] never do.
   *
   * In a run, every host that leads to this machine goes by them, so that a
   * page the user is testing here may call another local server by any name,
   * as it can by localhost: its Origin says where it is. A name that led to
   * a public address earlier is left out, since its site could point it here.
   */
  const chainRules = (host: string, port: number, verdict: { allow: boolean; cls?: HostClass }, tunnel: boolean): boolean =>
    !verdict.allow &&
    (verdict.cls === "loopback" || (policy.run === true && verdict.cls === "unspecified")) &&
    !policy.blockLoopback &&
    (isExplicitLoopback(host) ||
      (namesPort(policy.allowHosts, host, port) && (tunnel || isLocalhostName(host))) ||
      (policy.run === true && !publicNames.has(host.toLowerCase().replace(/\.+$/, ""))));
  /** Where to connect for a request the chain rules let through. */
  const chainAddress = (host: string, verdict: { address?: string }): string =>
    isExplicitLoopback(host) ? loopbackAddress(host) : (verdict.address ?? "localhost");
  // A record's target holds a path the page chose: a long one is cut before
  // it is kept, and only the first records are kept (records.ts).
  const block = (entry: BlockedRequest): void => {
    const target = clipTarget(entry.target);
    const record = target === entry.target ? entry : { ...entry, target };
    addGuardRecord(blocked, record);
    opts.onBlock?.(record);
  };
  const fail = (target: string, up: URL, reason: string): void => {
    const entry: FailedRequest = {
      target: clipTarget(target),
      via: shownUpstream(up),
      from: opts.upstream && up === opts.upstream ? "persona" : system ? "system" : "environment",
      ...(system && up !== opts.upstream ? { setIn: system.where } : {}),
      reason,
    };
    addGuardRecord(failed, entry);
    opts.onFail?.(entry);
  };
  const whyNotChained = (up: URL): string => (up.protocol === SYSTEM_PROXY_SCHEME && system?.problem) || unchainableReason(up);

  // Loopback is always reached directly: an upstream proxy cannot reach
  // this machine's own services, and Chromium itself never proxies loopback.
  // The same goes for the addresses of this machine's own interfaces.
  const upstreamFor = (tunnel: boolean, host: string, port: number, address?: string): URL | undefined => {
    const cls = address === undefined ? null : classifyHost(hostOf(address));
    if (cls !== null && reachesThisMachine(cls)) return undefined;
    if (address !== undefined && isOwnAddress(address)) return undefined;
    if (opts.upstream) return opts.upstream;
    if (bypassesUpstream(policy.upstream.noProxy, host, port)) return undefined;
    if (system) return systemUpstream(system, tunnel, host, port);
    return tunnel ? (policy.upstream.https ?? policy.upstream.http) : policy.upstream.http;
  };

  /** What a tunnel through the upstream leads to: the judged address, or with PIXELCHECK_UPSTREAM_RESOLVES=1 the name. */
  const tunnelTarget = (
    host: string,
    port: number,
    verdict: Extract<Verdict, { allow: true }>,
  ): { host: string; port: number; more?: readonly string[] } =>
    policy.upstreamResolves || !verdict.address ? { host, port } : { host: hostOf(verdict.address), port, more: verdict.more };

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
        res.writeHead(407, { "proxy-authenticate": PROXY_CHALLENGE }).end();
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
      let verdict = await judge(url.hostname, port);
      if (
        chainRules(url.hostname, port, verdict, false) &&
        (loopbackRequestAllowed(req.headers, "http", url.hostname, port) || (await pageHereAsks(req.method ?? "GET", url, req.headers)))
      ) {
        openedFromHere("http", url.hostname, port, req.headers);
        verdict = { allow: true, address: chainAddress(url.hostname, verdict) };
      }
      if (!verdict.allow) {
        const target = `${url.origin}${url.pathname}`;
        block({
          target,
          cls: verdict.cls,
          ...(verdict.address ? { address: verdict.address } : {}),
          ...(verdict.rebound ? { rebound: true } : {}),
        });
        res
          .writeHead(403, { "content-type": "text/plain; charset=utf-8", "x-pixelcheck-blocked": verdict.cls })
          .end(
            verdict.rebound
              ? `PixelCheck blocked this request: ${url.host} led to a public address earlier in this call and now leads to ${CLASS_TEXT[verdict.cls]}.`
              : `PixelCheck blocked this request: ${url.host} is ${CLASS_TEXT[verdict.cls]}.`,
          );
        return;
      }
      const headers: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!REQUEST_HOP_HEADERS.has(k) && v !== undefined) headers[k] = v;
      }
      const up = upstreamFor(false, url.hostname, port, verdict.address);
      const asked = `${url.origin}${url.pathname}`;
      if (up && !chainable(up)) {
        fail(asked, up, whyNotChained(up));
        res
          .writeHead(502, { "content-type": "text/plain; charset=utf-8", "x-pixelcheck-failed": "upstream" })
          .end(upstreamFailedPage(url.host, up, whyNotChained(up)));
        return;
      }
      // Through an upstream, by name only when PIXELCHECK_UPSTREAM_RESOLVES=1;
      // otherwise through a tunnel to the judged address, so the upstream
      // cannot look the name up again and reach another address. A socks5://
      // proxy fetches no pages: given the name, it still opens a tunnel.
      const resolves = policy.upstreamResolves === true;
      const byName = up?.protocol === "http:" && resolves;
      let target: http.RequestOptions;
      if (up && !byName) {
        const upstreamFailed = (reason: string): void => {
          fail(asked, up, reason);
          res
            .writeHead(502, { "content-type": "text/plain; charset=utf-8", "x-pixelcheck-failed": "upstream" })
            .end(upstreamFailedPage(url.host, up, reason));
        };
        if (!verdict.address && !resolves) {
          upstreamFailed(UNRESOLVED_HERE);
          return;
        }
        let tunnel: net.Socket;
        try {
          tunnel = await tunnelVia(up, tunnelTarget(url.hostname, port, verdict));
        } catch (err) {
          upstreamFailed(upstreamReason(err));
          return;
        }
        track(tunnel);
        // No `agent`: with one (even `false`), Node ignores createConnection
        // and connects to the request's host and port itself.
        target = { createConnection: () => tunnel, path: `${url.pathname}${url.search}`, headers };
      } else if (up) {
        target = { ...upstreamHost(up), path: url.href, headers: { ...headers, ...upstreamAuth(up) }, agent: false };
      } else if (verdict.address) {
        target = { ...reachAny({ address: verdict.address, more: verdict.more }), port, path: `${url.pathname}${url.search}`, headers, agent };
      } else {
        // The header lets the navigation fail and say so, instead of
        // returning this text as the page.
        res.writeHead(502, { "content-type": "text/plain", [UNRESOLVED_HEADER]: "1" }).end(`Could not resolve ${url.hostname}.`);
        return;
      }
      // The answer to the browser can fail on its own (the browser went
      // away). Without a listener that error would be thrown outside any
      // handler and stop the process running the guard.
      res.on("error", () => res.destroy());
      let timedOut = false;
      let answer: http.IncomingMessage | undefined;
      // Called when the site's answer stops before its end. A site's answer
      // that breaks (reset, short body, a trailer Node will not read) is cut
      // off, so the browser sees an incomplete answer instead of a complete
      // one or a wait. When the guard itself stopped waiting, it ends what
      // was passed on, as it always has.
      const stopped = (): void => {
        if (res.writableEnded || res.destroyed) return;
        answer?.unpipe(res);
        if (timedOut) res.end();
        else if (cuts) {
          cuts.add(url.href);
          if (cuts.size > MAX_CUTS) cuts.delete([...cuts][0]!);
          res.socket?.resetAndDestroy();
        } else res.destroy();
      };
      // Whether the browser's request has no body, so it can be sent again.
      const bodiless =
        (req.method === "GET" || req.method === "HEAD") &&
        req.headers["content-length"] === undefined &&
        req.headers["transfer-encoding"] === undefined;
      const send = (opts: http.RequestOptions, fresh: boolean): void => {
        // Whether the connection this request went out on was made: to the
        // proxy, when the upstream fetches by name.
        let reached = false;
        const out = http.request({ ...opts, method: req.method, setHost: false }, (upRes) => {
          answer = upRes;
          upRes.on("error", stopped);
          upRes.on("close", () => {
            if (!upRes.complete) stopped();
          });
          if (byName && upRes.statusCode === 407) {
            // The proxy wants a login: its own answer, not the page's. Through
            // a tunnel, the proxy has already answered; a 407 now is the site's.
            upRes.resume();
            const reason = BY_NAME_407;
            fail(asked, up!, reason);
            res
              .writeHead(502, { "content-type": "text/plain; charset=utf-8", "x-pixelcheck-failed": "upstream" })
              .end(upstreamFailedPage(url.host, up!, reason));
            return;
          }
          const back: http.OutgoingHttpHeaders = {};
          for (const [k, v] of Object.entries(upRes.headers)) {
            // A site does not get to say the guard refused or could not carry
            // it, that its own name did not resolve, or that it did not answer.
            if (!RESPONSE_HOP_HEADERS.has(k) && !GUARD_HEADERS.has(k) && v !== undefined) back[k] = v;
          }
          // The site writes this status line. Node reads a code of 000 or a
          // reason with a control character in it, but will not write either:
          // passed on as they are, writeHead would throw here, outside any
          // handler, and stop the process running the guard.
          const code = upRes.statusCode;
          const reason = upRes.statusMessage;
          try {
            if (code === undefined || code < 100 || code > 599) throw new Error(`status ${code}`);
            if (reason !== undefined && WRITABLE_REASON.test(reason)) res.writeHead(code, reason, back);
            else res.writeHead(code, back);
          } catch {
            upRes.resume();
            const invalid = "answered with a status line that is not valid HTTP";
            if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8", [NO_ANSWER_HEADER]: invalid });
            res.end(`PixelCheck could not pass on the answer from ${url.host}: its status line is not valid HTTP.`);
            return;
          }
          upRes.pipe(res);
        });
        // A site that switches protocols on a request that did not ask to
        // (this path never forwards an upgrade) has not answered it; Node
        // hands the socket over and would otherwise leave the browser waiting.
        out.on("upgrade", (_upRes, socket) => {
          socket.destroy();
          if (res.headersSent) {
            stopped();
            return;
          }
          res
            .writeHead(502, { "content-type": "text/plain; charset=utf-8", [NO_ANSWER_HEADER]: "switched protocols on a plain request" })
            .end(`PixelCheck could not pass on the answer from ${url.host}: it switched protocols on a plain request.`);
        });
        const proxyReached = byName ? after(REACH_PROXY_MS, () => out.destroy(new Error("the upstream proxy did not answer"))) : undefined;
        out.on("socket", (socket) =>
          whenConnected(socket, () => {
            reached = true;
            proxyReached?.();
          }),
        );
        out.setTimeout(policy.idleLimitMs ?? requestTimeoutMs, () => {
          timedOut = true;
          out.destroy(new Error("timed out"));
        });
        out.on("error", (err) => {
          proxyReached?.();
          // Once the answer has begun, the proxy did its part; what breaks
          // later is not recorded as its failure. Through a tunnel, the proxy
          // did its part once the tunnel opened.
          if (!res.headersSent) {
            // A pooled connection the site closed while it sat idle fails at
            // once with a reset, before the site has read the request. A
            // request without a body is sent again, once, on a new
            // connection, as browsers do; one with a body cannot be replayed.
            if (!fresh && answer === undefined && out.reusedSocket && bodiless && staleSocket(err)) {
              send({ ...opts, agent: false }, true);
              return;
            }
            if (byName) {
              // The proxy was asked to fetch the page: once it was reached,
              // a stall or a closed connection may be the site's.
              fail(asked, up!, byNameFailure(err, reached));
              res.writeHead(502, { "content-type": "text/plain", "x-pixelcheck-failed": "upstream" });
              res.end();
              return;
            }
            // Straight to the site, or through a tunnel the upstream opened:
            // the site did not answer. Said in a header the navigation reads,
            // so this 502 is not taken for the page.
            const reason = upstreamReason(err);
            res
              .writeHead(502, { "content-type": "text/plain; charset=utf-8", [NO_ANSWER_HEADER]: headerSafe(reason) })
              .end(`PixelCheck could not get an answer from ${url.host}: it ${reason}.`);
            return;
          }
          // Part of the site's answer has been passed on, and the rest is
          // not coming. Ending the answer while the site's bytes still flowed
          // into it threw outside any handler.
          stopped();
        });
        // A retry goes out after the browser's request has ended, so there is
        // nothing left to pipe; only requests without a body are retried.
        if (fresh) out.end();
        else req.pipe(out);
      };
      send(target, false);
    })();
  });

  /**
   * Connect to where `verdict` says that `url` leads, for a tunnel or a
   * WebSocket. When that is refused or fails, the answer for the browser.
   */
  const reach = async (url: URL, port: number, verdict: Verdict): Promise<net.Socket | string> => {
    const target = `${url.hostname}:${port}`;
    if (!verdict.allow) {
      block({
        target,
        cls: verdict.cls,
        ...(verdict.address ? { address: verdict.address } : {}),
        ...(verdict.rebound ? { rebound: true } : {}),
      });
      return `HTTP/1.1 403 Forbidden\r\nX-PixelCheck-Blocked: ${verdict.cls}\r\n\r\n`;
    }
    const upstreamFailed = "HTTP/1.1 502 Bad Gateway\r\nX-PixelCheck-Failed: upstream\r\n\r\n";
    const up = upstreamFor(true, url.hostname, port, verdict.address);
    if (up && !chainable(up)) {
      fail(target, up, whyNotChained(up));
      return upstreamFailed;
    }
    // As for plain requests: the upstream gets the judged address, not the
    // name, unless PIXELCHECK_UPSTREAM_RESOLVES=1.
    const byName = policy.upstreamResolves === true;
    if (up && !byName && !verdict.address) {
      fail(target, up, UNRESOLVED_HERE);
      return upstreamFailed;
    }
    try {
      if (up) return await tunnelVia(up, tunnelTarget(url.hostname, port, verdict));
      if (verdict.address) return await connectDirect({ address: verdict.address, more: verdict.more }, port);
    } catch (err) {
      if (up) {
        // Given the name, the proxy turned down the name: the hint to send
        // it names would point at a setting that is already on.
        const reason = upstreamReason(err);
        fail(target, up, byName && refusedTunnel(reason) ? `${reason} to this name` : reason);
        return upstreamFailed;
      }
    }
    return "HTTP/1.1 502 Bad Gateway\r\n\r\n";
  };

  /** From now on each of the two ends with the other. False when the browser's has ended already. */
  const endTogether = (socket: Duplex, remote: net.Socket): boolean => {
    if (socket.destroyed) {
      remote.destroy();
      return false;
    }
    track(remote);
    remote.on("error", () => socket.destroy());
    socket.on("close", () => remote.destroy());
    remote.on("close", () => socket.destroy());
    return true;
  };

  // Tunnels: https and wss, and ws in most browsers.
  server.on("connect", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    track(socket);
    socket.on("error", () => socket.destroy());
    void (async () => {
      if (!authorized(req)) {
        socket.end(`HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${PROXY_CHALLENGE}\r\n\r\n`);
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
      const verdict = await judge(url.hostname, port);
      if (chainRules(url.hostname, port, verdict, true)) {
        // Answer first: the client says what the tunnel is for only once it is open.
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const first = await peek(socket, head);
        if (!first || !(await loopbackTunnelAllowed(first, url.hostname, port))) {
          if (first) block({ target, cls: verdict.allow ? "loopback" : verdict.cls, ...(isExplicitLoopback(url.hostname) || !verdict.address ? {} : { address: verdict.address }) });
          socket.destroy();
          return;
        }
        let remote: net.Socket;
        try {
          remote = await connectDirect({ address: chainAddress(url.hostname, verdict) }, port);
        } catch {
          socket.destroy();
          return;
        }
        if (!endTogether(socket, remote)) return;
        remote.write(first);
        remote.pipe(socket);
        socket.pipe(remote);
        return;
      }
      const remote = await reach(url, port, verdict);
      if (typeof remote === "string") {
        socket.end(remote);
        return;
      }
      if (!endTogether(socket, remote)) return;
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) remote.write(head);
      remote.pipe(socket);
      socket.pipe(remote);
    })();
  });

  // A WebSocket sent as a plain request, as WebKit does on macOS for ws://,
  // and on Windows, where it asks for the path alone, as it would the site.
  // The site is asked by the guard, so that nothing but a WebSocket it takes
  // goes on over the browser's connection.
  server.on("upgrade", (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const answer = (status: number, headers = ""): void => {
      if (socket.writableEnded) return;
      socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ""}\r\n${headers}Content-Length: 0\r\nConnection: close\r\n\r\n`);
    };
    void (async () => {
      if (!authorized(req)) return answer(407, `Proxy-Authenticate: ${PROXY_CHALLENGE}\r\n`);
      let url: URL;
      try {
        url = new URL(req.url?.startsWith("/") ? `ws://${header(req.headers, "host")}${req.url}` : (req.url ?? ""));
      } catch {
        return answer(400);
      }
      if (!/^(ws|http):$/.test(url.protocol) || !/^websocket$/i.test(header(req.headers, "upgrade"))) return answer(501);
      const port = Number(url.port || 80);
      let verdict = await judge(url.hostname, port);
      if (chainRules(url.hostname, port, verdict, true) && originIsLoopback(req.headers, localOrigin(url.hostname, port))) {
        verdict = { allow: true, address: chainAddress(url.hostname, verdict) };
      }
      const remote = await reach(url, port, verdict);
      if (typeof remote === "string") {
        socket.end(remote);
        return;
      }
      if (socket.destroyed) {
        remote.destroy();
        return;
      }
      track(remote);
      const headers: http.OutgoingHttpHeaders = { connection: "Upgrade", upgrade: "websocket" };
      for (const [k, v] of Object.entries(req.headers)) {
        if (!REQUEST_HOP_HEADERS.has(k) && v !== undefined) headers[k] = v;
      }
      const out = http.request({ createConnection: () => remote, path: `${url.pathname}${url.search}`, headers, setHost: false });
      const gone = (): void => void out.destroy();
      socket.on("close", gone);
      out.setTimeout(policy.idleLimitMs ?? requestTimeoutMs, () => out.destroy(new Error("timed out")));
      out.on("error", () => answer(502));
      out.on("response", (res) => {
        // A 407 is about the site's own proxy, if it has one, not about this one.
        const status = res.statusCode ?? 0;
        answer(status >= 200 && status <= 599 && status !== 407 ? status : 502);
        res.on("error", () => undefined);
        res.destroy();
      });
      out.on("upgrade", (res, _socket, first) => {
        remote.setTimeout(0);
        socket.off("close", gone);
        if (!endTogether(socket, remote)) return;
        const lines = res.rawHeaders.flatMap((name, i, all) =>
          i % 2 === 0 && !GUARD_HEADERS.has(name.toLowerCase()) ? [`${name}: ${all[i + 1]}\r\n`] : [],
        );
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join("")}\r\n`, "latin1");
        if (first.length > 0) socket.write(first);
        if (head.length > 0) remote.write(head);
        remote.pipe(socket);
        socket.pipe(remote);
      });
      out.end();
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as net.AddressInfo;

  let closing: Promise<void> | undefined;
  return {
    proxy: { server: `http://127.0.0.1:${port}`, username, password, bypass: "<-loopback>" },
    beginChain,
    resetWhenCut: () => void (cuts ??= new Set()),
    wasCut: (address) => cuts?.delete(withoutFragment(address)) === true,
    ...(seen ? { seen } : {}),
    blocked,
    failed,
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
