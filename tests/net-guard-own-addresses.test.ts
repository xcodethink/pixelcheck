/**
 * The addresses of this machine's own network interfaces count as this
 * machine.
 *
 * A server listening on every interface answers on the machine's network
 * address as well as on 127.0.0.1. The guard judged that address by its
 * class alone: with PIXELCHECK_ALLOW_PRIVATE=1 a page from another site
 * reached the server at http://<the machine's LAN address>:<port>/, while
 * the same port at 127.0.0.1 was refused; and a global IPv6 address of the
 * machine counted as public under every setting, so a page could point a
 * name of its own at it. Both now go by the rules for 127.0.0.1.
 */
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests, hostOf, judgeHost } from "../src/core/net-guard/judge.js";
import { _setOwnAddressesForTests } from "../src/core/net-guard/own-addresses.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { classifyHost } from "../src/core/net-guard/host-class.js";
import { assertSafeUrlResolved, UnsafeUrlError } from "../src/core/url-guard.js";

const policy = (over: Partial<NetGuardPolicy> = {}): NetGuardPolicy => ({
  allowPrivate: false,
  allowHosts: [],
  upstream: { noProxy: [] },
  ...over,
});

const OWN_V4 = "192.168.77.50";
const OWN_V6 = "2a01:4f8:1:2::50";
const NAMES: Record<string, string> = {
  "own-v6.test": OWN_V6,
  "own-v4.test": OWN_V4,
  "neighbour.test": "192.168.77.51",
};

beforeEach(() => {
  _setOwnAddressesForTests(["127.0.0.1", "::1", OWN_V4, OWN_V6, "fe80::1%en0"]);
  _setResolverForTests(async (host) => {
    const address = NAMES[host];
    if (address) return [address];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("judgeHost and this machine's own addresses", () => {
  it("refuses the machine's own LAN address as this machine, even with PIXELCHECK_ALLOW_PRIVATE", async () => {
    const p = policy({ allowPrivate: true });
    expect(await judgeHost(p, OWN_V4, 3000)).toEqual({ allow: false, cls: "loopback", address: OWN_V4 });
    expect(await judgeHost(p, "own-v4.test", 3000)).toEqual({ allow: false, cls: "loopback", address: OWN_V4 });
  });

  it("still opens another machine on the same network with PIXELCHECK_ALLOW_PRIVATE", async () => {
    const p = policy({ allowPrivate: true });
    expect(await judgeHost(p, "192.168.77.51", 3000)).toEqual({ allow: true, address: "192.168.77.51" });
    expect(await judgeHost(p, "neighbour.test", 3000)).toEqual({ allow: true, address: "192.168.77.51" });
  });

  it("refuses a name a page points at the machine's own global IPv6 address, under the default settings", async () => {
    // A global address: public by its class.
    expect(classifyHost(hostOf(OWN_V6))).toBeNull();
    expect(await judgeHost(policy(), "own-v6.test", 443)).toEqual({ allow: false, cls: "loopback", address: OWN_V6 });
    expect(await judgeHost(policy(), `[${OWN_V6}]`, 443)).toEqual({ allow: false, cls: "loopback", address: OWN_V6 });
  });

  it("refuses the IPv4-mapped form of an own address", async () => {
    const verdict = await judgeHost(policy({ allowPrivate: true }), `[::ffff:${OWN_V4}]`, 3000);
    expect(verdict.allow).toBe(false);
    expect(verdict).toMatchObject({ cls: "loopback" });
  });

  it("refuses the IPv4-mapped form as URL.hostname spells it, in hex", async () => {
    const host = new URL(`http://[::ffff:${OWN_V4}]:3000/`).hostname;
    expect(host).not.toContain(".");
    const verdict = await judgeHost(policy({ allowPrivate: true }), host, 3000);
    expect(verdict).toMatchObject({ allow: false, cls: "loopback" });
  });

  it("refuses an own IPv6 address written out in full, in upper case", async () => {
    // OWN_V6 is 2a01:4f8:1:2::50.
    const verdict = await judgeHost(policy(), "[2A01:04F8:0001:0002:0000:0000:0000:0050]", 443);
    expect(verdict).toMatchObject({ allow: false, cls: "loopback" });
  });

  it("refuses a page opened at the hex IPv4-mapped form of the LAN address", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "1");
    const err = await assertSafeUrlResolved(`http://[::ffff:${OWN_V4}]:3000/`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
  });

  it("refuses an own link-local address as this machine", async () => {
    const verdict = await judgeHost(policy({ allowHosts: [{ host: "[fe80::1]" }] as never }), "[fe80::1]", 80);
    expect(verdict).toMatchObject({ allow: false, cls: "loopback" });
  });
});

describe("opening the machine's own LAN address as the page", () => {
  it("is refused with the advice to use localhost", async () => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "1");
    const err = await assertSafeUrlResolved(`http://${OWN_V4}:3000/`).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(UnsafeUrlError);
    expect((err as Error).message).toMatch(/localhost/);
  });
});

/** The first IPv4 address of this machine that is not loopback, if any. */
function realLanAddress(): string | undefined {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const info of list ?? []) {
      if (info.family === "IPv4" && !info.internal) return info.address;
    }
  }
  return undefined;
}

const lan = realLanAddress();

describe.skipIf(lan === undefined)("a server listening on every interface, reached through the guard", () => {
  let server: net.Server | undefined;
  let g: GuardProxy | undefined;
  let seen = 0;

  beforeEach(async () => {
    _setOwnAddressesForTests(null);
    seen = 0;
    server = net.createServer((sock) => {
      seen++;
      sock.on("error", () => sock.destroy());
      sock.once("data", () => sock.end("HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecret"));
    });
    await new Promise<void>((r) => server!.listen(0, "0.0.0.0", () => r()));
  });

  afterEach(async () => {
    await g?.close();
    g = undefined;
    await new Promise<void>((r) => server!.close(() => r()));
  });

  it("refuses a page from another site at the machine's LAN address, as at 127.0.0.1", async () => {
    g = await startGuardProxy({ policy: policy({ allowPrivate: true }) });
    const port = (server!.address() as net.AddressInfo).port;
    const proxy = new URL(g.proxy.server);
    const auth = `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: proxy.hostname,
          port: Number(proxy.port),
          path: `http://${lan}:${port}/secret`,
          headers: {
            host: `${lan}:${port}`,
            "proxy-authorization": auth,
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "cors",
            "sec-fetch-dest": "empty",
          },
          agent: false,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.setTimeout(5000, () => req.destroy(new Error("no answer within 5 s")));
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(403);
    expect(seen).toBe(0);
    expect(g.blocked.map((b) => b.cls)).toEqual(["loopback"]);
  });
});
