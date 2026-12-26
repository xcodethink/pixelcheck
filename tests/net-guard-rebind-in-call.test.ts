/**
 * A name that changes to a private address partway through a call.
 *
 * With PIXELCHECK_ALLOW_HOSTS naming a private address (`10.0.0.5:8080`),
 * the guard let in any name that resolved to it, and it looks a name up
 * again once the address it kept is 30 seconds old. A site could answer with its own public address
 * first, so its page loaded, then point its name at 10.0.0.5 (DNS
 * rebinding): the page's next request to its own origin reached the
 * private server, and over plain http the page read the answer as its
 * own. Within one call, a name that led to a public address is now
 * refused at an address only an entry for the address opens.
 *
 * What the settings mean otherwise is unchanged: a name whose first answer
 * is the named address keeps it, an entry naming the host and
 * PIXELCHECK_ALLOW_PRIVATE still open it, the address itself still opens,
 * and each call starts with nothing remembered.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { _setLookupKeepForTests } from "../src/core/net-guard/lookups.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { _setDialForTests, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { addGuardRecord } from "../src/core/net-guard/records.js";
import { blockedNotice, closeScope, runWithNetGuard, startScopedGuardProxy, type NetGuardScope } from "../src/core/net-guard/scope.js";

/** The site's own public address, and the private address an entry names. Both are served by the local test server. */
const PUBLIC = "203.0.113.5";
const PRIVATE = "10.0.0.5";
const NAME = "rebind.test";

const FOLLOWS_DNS =
  "An entry for a name allows it at any private address the name resolves to, now or later, so add one only for a name you control.";

/** What the resolver answers for NAME, one answer per lookup, in order. */
let answers: string[][] = [];
/** The addresses the guard connected to, in order. */
let dialed: string[] = [];
let server: http.Server;
let port: number;
let paths: string[];

beforeEach(async () => {
  // A public address is kept for 30 seconds; these tests are about the
  // lookup after that, so nothing is kept here.
  _setLookupKeepForTests(0);
  answers = [];
  dialed = [];
  paths = [];
  _setResolverForTests(async (host) => {
    const next = host === NAME ? answers.shift() : undefined;
    if (next) return next;
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
  _setDialForTests((address) => {
    dialed.push(address);
    return address === PUBLIC || address === PRIVATE ? "127.0.0.1" : address;
  });
  server = http.createServer((req, res) => {
    paths.push(String(req.url));
    res.writeHead(200, { "content-type": "text/plain" }).end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  port = (server.address() as net.AddressInfo).port;
});
afterEach(async () => {
  _setLookupKeepForTests(null);
  _setResolverForTests(null);
  _setDialForTests(null);
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [{ host: PRIVATE, port }],
  upstream: { noProxy: [] },
  ...over,
});

/** Run `fn` as one tool call does: inside a guard scope, closing its guards afterwards. */
async function inCall(p: NetGuardPolicy, fn: () => Promise<void>): Promise<NetGuardScope> {
  const { scope, result } = runWithNetGuard(p, fn);
  try {
    await result;
  } finally {
    await closeScope(scope);
  }
  return scope;
}

async function guard(): Promise<GuardProxy> {
  const g = await startScopedGuardProxy();
  if (!g) throw new Error("no guard scope");
  return g;
}

function auth(g: GuardProxy): string {
  return `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
}

/** A plain http request through the guard, as the browser sends it. */
function get(g: GuardProxy, url: string): Promise<{ status: number; body: string; blocked?: string }> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxy.hostname,
        port: Number(proxy.port),
        path: url,
        headers: { host: new URL(url).host, "proxy-authorization": auth(g) },
        agent: false,
      },
      (res) => {
        let body = "";
        res.on("data", (d) => (body += d));
        res.on("end", () => {
          const blocked = res.headers["x-pixelcheck-blocked"];
          resolve({ status: res.statusCode ?? 0, body, ...(typeof blocked === "string" ? { blocked } : {}) });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

/** A tunnel through the guard (https, wss, ws); resolves to the guard's status. */
function tunnel(g: GuardProxy, target: string): Promise<number> {
  const proxy = new URL(g.proxy.server);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxy.hostname,
      port: Number(proxy.port),
      method: "CONNECT",
      path: target,
      headers: { host: target, "proxy-authorization": auth(g) },
      agent: false,
    });
    req.once("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.once("error", reject);
    req.end();
  });
}

describe("a name that led to a public address earlier in the call", () => {
  it("keeps that address while it is kept, whatever the name leads to by then", async () => {
    _setLookupKeepForTests(null);
    answers = [[PUBLIC], [PRIVATE]];
    await inCall(policy(), async () => {
      const g = await guard();
      await get(g, `http://${NAME}:${port}/`);
      expect((await get(g, `http://${NAME}:${port}/second`)).status).toBe(200);
    });
    expect(dialed).toEqual([PUBLIC, PUBLIC]);
    expect(answers).toEqual([[PRIVATE]]);
  });

  it("is refused when it then leads to a private address only an entry for the address opens", async () => {
    answers = [[PUBLIC], [PRIVATE]];
    let second: Awaited<ReturnType<typeof get>> | undefined;
    const scope = await inCall(policy(), async () => {
      const g = await guard();
      expect((await get(g, `http://${NAME}:${port}/`)).status).toBe(200);
      second = await get(g, `http://${NAME}:${port}/secret`);
    });
    expect(second?.status).toBe(403);
    expect(second?.blocked).toBe("private");
    expect(second?.body).toBe(
      `PixelCheck blocked this request: ${NAME}:${port} led to a public address earlier in this call and now leads to a private network address.`,
    );
    // The private server was never asked.
    expect(paths).toEqual(["/"]);
    expect(dialed).toEqual([PUBLIC]);
    expect(scope.blocked).toEqual([{ target: `http://${NAME}:${port}/secret`, cls: "private", address: PRIVATE, rebound: true }]);
  });

  it("is refused in a tunnel too", async () => {
    answers = [[PUBLIC], [PRIVATE]];
    const scope = await inCall(policy(), async () => {
      const g = await guard();
      expect(await tunnel(g, `${NAME}:${port}`)).toBe(200);
      expect(await tunnel(g, `${NAME}:${port}`)).toBe(403);
    });
    expect(dialed).toEqual([PUBLIC]);
    expect(scope.blocked).toEqual([{ target: `${NAME}:${port}`, cls: "private", address: PRIVATE, rebound: true }]);
  });

  it("is refused in every browser context of the call", async () => {
    answers = [[PUBLIC], [PRIVATE]];
    const scope = await inCall(policy(), async () => {
      expect((await get(await guard(), `http://${NAME}:${port}/`)).status).toBe(200);
      expect((await get(await guard(), `http://${NAME}:${port}/secret`)).status).toBe(403);
    });
    expect(scope.blocked).toHaveLength(1);
    expect(paths).toEqual(["/"]);
  });

  it("is refused after a first answer that was the private address", async () => {
    // Answering with the private address first, then its own, would bring the
    // site's script into a page from the private server, and the third
    // answer would let that script read the server.
    answers = [[PRIVATE], [PUBLIC], [PRIVATE]];
    const statuses: number[] = [];
    await inCall(policy(), async () => {
      const g = await guard();
      for (const path of ["/", "/app.js", "/secret"]) statuses.push((await get(g, `http://${NAME}:${port}${path}`)).status);
    });
    expect(statuses).toEqual([200, 200, 403]);
    expect(dialed).toEqual([PRIVATE, PUBLIC]);
  });

  it("goes to a public address in the same answer instead", async () => {
    answers = [[PUBLIC], [PRIVATE, PUBLIC]];
    const scope = await inCall(policy(), async () => {
      const g = await guard();
      expect((await get(g, `http://${NAME}:${port}/`)).status).toBe(200);
      expect((await get(g, `http://${NAME}:${port}/next`)).status).toBe(200);
    });
    expect(dialed).toEqual([PUBLIC, PUBLIC]);
    expect(scope.blocked).toEqual([]);
  });

  it("still leaves the address itself open", async () => {
    answers = [[PUBLIC], [PRIVATE]];
    await inCall(policy(), async () => {
      const g = await guard();
      expect((await get(g, `http://${NAME}:${port}/`)).status).toBe(200);
      expect((await get(g, `http://${NAME}:${port}/secret`)).status).toBe(403);
      expect((await get(g, `http://${PRIVATE}:${port}/direct`)).status).toBe(200);
    });
    expect(paths).toEqual(["/", "/direct"]);
  });
});

describe("what the settings open otherwise", () => {
  it("lets in a name whose first answer is the private address an entry names, then and later", async () => {
    answers = [[PRIVATE], [PRIVATE], [PRIVATE]];
    const scope = await inCall(policy(), async () => {
      const g = await guard();
      for (const path of ["/", "/a", "/b"]) expect((await get(g, `http://${NAME}:${port}${path}`)).status).toBe(200);
    });
    expect(paths).toEqual(["/", "/a", "/b"]);
    expect(scope.blocked).toEqual([]);
  });

  it("lets in a name an entry names, and every name under PIXELCHECK_ALLOW_PRIVATE", async () => {
    for (const p of [
      policy({ allowHosts: [{ host: PRIVATE, port }, { host: NAME, port }] }),
      policy({ allowHosts: [], allowPrivate: true }),
    ]) {
      answers = [[PUBLIC], [PRIVATE]];
      dialed = [];
      const scope = await inCall(p, async () => {
        const g = await guard();
        expect((await get(g, `http://${NAME}:${port}/`)).status).toBe(200);
        expect((await get(g, `http://${NAME}:${port}/next`)).status).toBe(200);
      });
      expect(dialed).toEqual([PUBLIC, PRIVATE]);
      expect(scope.blocked).toEqual([]);
    }
  });

  it("starts each call with nothing remembered", async () => {
    answers = [[PUBLIC]];
    await inCall(policy(), async () => {
      expect((await get(await guard(), `http://${NAME}:${port}/`)).status).toBe(200);
    });
    answers = [[PRIVATE], [PRIVATE]];
    const scope = await inCall(policy(), async () => {
      const g = await guard();
      expect((await get(g, `http://${NAME}:${port}/a`)).status).toBe(200);
      expect((await get(g, `http://${NAME}:${port}/b`)).status).toBe(200);
    });
    expect(dialed).toEqual([PUBLIC, PRIVATE, PRIVATE]);
    expect(scope.blocked).toEqual([]);
  });
});

describe("the notice for a name refused this way", () => {
  it("says why, and to name the host to reach the address by it", () => {
    const text = blockedNotice([{ target: "http://rebind.test:8080/secret", cls: "private", address: PRIVATE, rebound: true }])!;
    expect(text).toContain(
      "- http://rebind.test:8080 (a private network address, resolved to 10.0.0.5; the name led to a public address earlier in this call)",
    );
    expect(text).toContain(
      "A name that led to a public address earlier in this call, and then to a private address that PIXELCHECK_ALLOW_HOSTS names, is refused: " +
        "a site can point its own name at a machine on your network partway through a call (DNS rebinding)",
    );
    expect(text).toContain(
      "To reach that address by this name, add the name itself to PIXELCHECK_ALLOW_HOSTS (host or host:port) in the PixelCheck MCP server's environment and restart it, or open the address directly. " +
        FOLLOWS_DNS,
    );
    // The advice for private hosts would not lift it: the entry is there.
    expect(text).not.toContain("To allow private hosts");
    expect(text.split(FOLLOWS_DNS)).toHaveLength(2);
  });

  it("says the advice for a name once next to the advice for other private hosts", () => {
    const text = blockedNotice([
      { target: "http://rebind.test:8080/secret", cls: "private", address: PRIVATE, rebound: true },
      { target: "http://10.0.0.9/", cls: "private" },
    ])!;
    expect(text).toContain("To allow private hosts");
    expect(text).toContain("add the name itself to PIXELCHECK_ALLOW_HOSTS");
    expect(text.split(FOLLOWS_DNS)).toHaveLength(2);
  });

  it("does not suggest naming the host for a link-local address, which a name never opens", () => {
    const text = blockedNotice([{ target: "http://rebind.test/", cls: "link-local", address: "169.254.10.20", rebound: true }])!;
    expect(text).toContain("A link-local address opens only by the address itself, so open it directly.");
    expect(text).not.toContain("add the name itself");
    expect(text).not.toContain(FOLLOWS_DNS);
  });

  it("gives that advice for a name refused after the list of refused requests was full", () => {
    // The list keeps its first 50 records and only counts the rest (records.ts).
    const { scope } = runWithNetGuard(policy(), () => undefined);
    for (let i = 0; i < 50; i++) addGuardRecord(scope.blocked, { target: `http://metadata.test/${i}`, cls: "metadata" });
    addGuardRecord(scope.blocked, { target: "http://rebind.test:8080/secret", cls: "private", address: PRIVATE, rebound: true });
    expect(scope.blocked.some((b) => b.rebound)).toBe(false);
    const text = blockedNotice(scope.blocked)!;
    expect(text).toContain("add the name itself to PIXELCHECK_ALLOW_HOSTS");
    // The refusal is for a name an entry's address answered: the advice for private hosts would not lift it.
    expect(text).not.toContain("To allow private hosts");
  });
});
