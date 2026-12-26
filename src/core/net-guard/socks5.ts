/**
 * A connection through a SOCKS5 proxy (RFC 1928, with the user name and
 * password of RFC 1929).
 *
 * Chromium can use such a proxy itself, but then the network guard would not
 * see where a page's requests go. So the guard does the talking: it judges
 * the address and asks the proxy to connect to it (proxy.ts).
 */
import * as net from "node:net";

const VERSION = 5;
const METHOD_NONE = 0;
const METHOD_LOGIN = 2;
const METHOD_REFUSED = 0xff;
const CONNECT = 1;
const IPV4 = 1;
const DOMAIN = 3;
const IPV6 = 4;

/** How long a proxy may take to be reached and to say hello: long enough for two lost packets. */
export const REACH_PROXY_MS = 4_000;

/** The reasons below complete "the proxy <address> …". */
export const NOT_SOCKS5 = "did not answer as a SOCKS5 proxy does";
export const SOCKS5_WANTS_LOGIN = "asks for a user name and password";
export const SOCKS5_LOGIN_REFUSED = "did not accept the user name and password";
export const SOCKS5_OTHER_LOGIN = "asks for another kind of login than a user name and password";
export const SOCKS5_LOGIN_TOO_LONG = "cannot be given this login: a user name or password may be 255 bytes long at most";
/** The proxy's rules turned the address down. Given a name: {@link SOCKS5_NAME_NOT_ALLOWED}. */
export const SOCKS5_NOT_ALLOWED = "does not allow connecting to this address";
export const SOCKS5_NAME_NOT_ALLOWED = "does not allow connecting to this name";
export const SOCKS5_ADDRESS_KIND = "does not take this kind of address";
const NO_CONNECT = "does not open connections (it answered CONNECT with \"command not supported\")";
const COULD_NOT_CONNECT = "could not connect there: ";

/** What the proxy says went wrong between it and the site. */
const SITE_FAILURES: Readonly<Record<number, string>> = {
  1: "general failure",
  3: "network unreachable",
  4: "host unreachable",
  5: "connection refused",
  6: "the connection timed out on its way",
};

/** Whether the proxy worked and it is the site that it could not reach. */
export function socks5SiteFailed(reason: string): boolean {
  return reason.startsWith(COULD_NOT_CONNECT);
}

/** The proxy said no, or not in a way that can be understood. The message completes "the proxy <address> …". */
export class Socks5Error extends Error {
  constructor(
    reason: string,
    /** Another address of the same site may do. */
    readonly otherAddressMayDo = false,
  ) {
    super(reason);
    this.name = "Socks5Error";
  }
}

export interface Socks5Login {
  user: string;
  pass: string;
}

export interface Socks5Target {
  /** An address, IPv6 with or without brackets, or a name for the proxy to look up. */
  host: string;
  port: number;
  /** The site's other addresses, to try when the proxy cannot connect to `host`. */
  more?: readonly string[];
}

/**
 * Runs `late` after `ms`, unless the returned function is called first. When
 * this process was too busy to look, what arrived meanwhile is read first.
 */
export function after(ms: number, late: () => void): () => void {
  let done = false;
  const timer = setTimeout(() => setImmediate(() => done || late()), ms);
  return () => {
    done = true;
    clearTimeout(timer);
  };
}

function closed(): Error {
  return Object.assign(new Error("the proxy closed the connection"), { code: "ECONNRESET" });
}

/** The next `n` bytes; what follows them stays in the socket. */
function read(socket: net.Socket, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const settle = (act: () => void): void => {
      socket.off("readable", look).off("end", ended).off("close", ended);
      act();
    };
    const look = (): void => {
      const bytes = socket.read(n) as Buffer | null;
      if (bytes === null) return;
      settle(() => (bytes.length === n ? resolve(bytes) : reject(closed())));
    };
    const ended = (): void => settle(() => reject(socket.errored ?? closed()));
    socket.on("readable", look).on("end", ended).on("close", ended);
    if (socket.destroyed) ended();
    else look();
  });
}

function ipv6Bytes(address: string): number[] {
  // `URL` writes every spelling as groups in hex, with "::" at most once.
  const [head = "", tail = ""] = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::");
  const groups = (part: string): number[] => (part === "" ? [] : part.split(":").map((g) => parseInt(g, 16)));
  const before = groups(head);
  const behind = groups(tail);
  const zeros = Array<number>(8 - before.length - behind.length).fill(0);
  return [...before, ...zeros, ...behind].flatMap((g) => [g >> 8, g & 0xff]);
}

function addressField(host: string): Buffer {
  const bare = host.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (net.isIPv4(bare)) return Buffer.from([IPV4, ...bare.split(".").map(Number)]);
  if (net.isIPv6(bare)) return Buffer.from([IPV6, ...ipv6Bytes(bare)]);
  const name = Buffer.from(bare, "utf8");
  if (name.length > 255) throw new Socks5Error("cannot be given a name of more than 255 bytes");
  return Buffer.concat([Buffer.from([DOMAIN, name.length]), name]);
}

async function signIn(socket: net.Socket, login: Socks5Login | undefined): Promise<void> {
  const user = Buffer.from(login?.user ?? "", "utf8");
  const pass = Buffer.from(login?.pass ?? "", "utf8");
  if (user.length > 255 || pass.length > 255) throw new Socks5Error(SOCKS5_LOGIN_TOO_LONG);
  socket.write(Buffer.from(login ? [VERSION, 2, METHOD_NONE, METHOD_LOGIN] : [VERSION, 1, METHOD_NONE]));
  const [version, method] = await read(socket, 2);
  if (version !== VERSION) throw new Socks5Error(NOT_SOCKS5);
  if (method === METHOD_NONE) return;
  if (!login) throw new Socks5Error(method === METHOD_REFUSED || method === METHOD_LOGIN ? SOCKS5_WANTS_LOGIN : NOT_SOCKS5);
  if (method === METHOD_REFUSED) throw new Socks5Error(SOCKS5_OTHER_LOGIN);
  if (method !== METHOD_LOGIN) throw new Socks5Error(NOT_SOCKS5);
  socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
  const [, status] = await read(socket, 2);
  if (status !== 0) throw new Socks5Error(SOCKS5_LOGIN_REFUSED);
}

async function askToConnect(socket: net.Socket, host: string, port: number): Promise<void> {
  const to = addressField(host);
  const byName = to[0] === DOMAIN;
  socket.write(Buffer.concat([Buffer.from([VERSION, CONNECT, 0]), to, Buffer.from([port >> 8, port & 0xff])]));
  const [version, answer, , kind] = await read(socket, 4);
  if (version !== VERSION) throw new Socks5Error(NOT_SOCKS5);
  if (answer === 2) throw new Socks5Error(byName ? SOCKS5_NAME_NOT_ALLOWED : SOCKS5_NOT_ALLOWED);
  if (answer === 7) throw new Socks5Error(NO_CONNECT);
  if (answer === 8) throw new Socks5Error(SOCKS5_ADDRESS_KIND, true);
  if (answer !== 0) throw new Socks5Error(`${COULD_NOT_CONNECT}${SITE_FAILURES[answer!] ?? `answer ${answer}`}`, true);
  // The address the proxy connected from, which nobody needs.
  const length = kind === IPV4 ? 4 : kind === IPV6 ? 16 : kind === DOMAIN ? (await read(socket, 1))[0]! : undefined;
  if (length === undefined) throw new Socks5Error(NOT_SOCKS5);
  await read(socket, length + 2);
}

async function connectOnce(
  proxy: net.TcpNetConnectOpts,
  login: Socks5Login | undefined,
  host: string,
  port: number,
  siteMs: number,
): Promise<net.Socket> {
  const socket = net.connect(proxy);
  // `read` reports what went wrong; an error between two reads must not be
  // thrown outside any handler.
  socket.on("error", () => {});
  let cancel = after(REACH_PROXY_MS, () => socket.destroy(new Socks5Error("did not answer")));
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve).once("error", reject);
    });
    await signIn(socket, login);
    cancel();
    cancel = after(siteMs, () =>
      socket.destroy(new Socks5Error(`${COULD_NOT_CONNECT}no answer in ${Math.round(siteMs / 1000)} seconds`)),
    );
    await askToConnect(socket, host, port);
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  } finally {
    cancel();
  }
}

/**
 * Connect to `to` through the proxy at `proxy`. The proxy gets
 * {@link REACH_PROXY_MS} to be reached and take the login, and `siteMs` for
 * each address of the site.
 */
export async function connectThroughSocks5(
  proxy: net.TcpNetConnectOpts,
  login: Socks5Login | undefined,
  to: Socks5Target,
  siteMs: number,
): Promise<net.Socket> {
  let first: unknown;
  for (const host of [to.host, ...(to.more ?? [])]) {
    try {
      return await connectOnce(proxy, login, host, to.port, siteMs);
    } catch (err) {
      first ??= err;
      if (!(err instanceof Socks5Error && err.otherAddressMayDo)) throw err;
    }
  }
  throw first;
}
