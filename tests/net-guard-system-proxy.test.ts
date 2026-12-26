/**
 * PIXELCHECK_USE_SYSTEM_PROXY=1: with no proxy variable set, the network
 * guard forwards through the proxy that macOS or Windows is set to, as the
 * settings say. Without the switch nothing is read and nothing changes.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { bypassesUpstream, policyFromEnv, type NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { startGuardProxy, type GuardProxy } from "../src/core/net-guard/proxy.js";
import { NetGuardUnavailableError, networkGuardLines, RunGuard } from "../src/core/net-guard/run-guard.js";
import { currentNetGuard, failedNotice } from "../src/core/net-guard/scope.js";
import {
  _setSystemProxyForTests,
  _setSystemRouteForTests,
  scutilRoute,
  SYSTEM_PROXY_AUTOMATIC,
  SYSTEM_PROXY_OTHER_KIND,
  SYSTEM_PROXY_UNREAD,
  systemGoesDirect,
  systemRoute,
  windowsRoute,
  type SystemRoute,
} from "../src/core/net-guard/system-proxy.js";
import { startSocks5Server, type Socks5Server } from "./fixtures/socks5-server.js";

const PUBLIC = "93.184.216.34";
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];

beforeEach(() => {
  for (const name of [...PROXY_VARIABLES, "PIXELCHECK_USE_SYSTEM_PROXY"]) vi.stubEnv(name, "");
});
afterEach(() => {
  _setSystemRouteForTests(undefined);
  _setSystemProxyForTests(undefined);
  _setResolverForTests(null);
  vi.unstubAllEnvs();
});

const scutil = (lines: string[], nested: string[] = []): string =>
  [
    "<dictionary> {",
    "  ExceptionsList : <array> {",
    "    0 : *.local",
    "    1 : 169.254/16",
    "    2 : intranet.corp:8443",
    "  }",
    "  FTPPassive : 1",
    ...lines.map((l) => `  ${l}`),
    ...(nested.length > 0 ? ["  __SCOPED__ : <dictionary> {", "    en0 : <dictionary> {", ...nested.map((l) => `      ${l}`), "    }", "  }"] : []),
    "}",
    "",
  ].join("\n");

const reg = (values: Record<string, [string, string]>): string =>
  [
    "",
    "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
    ...Object.entries(values).map(([name, [type, data]]) => `    ${name}    ${type}    ${data}`),
    "",
    "",
  ].join("\r\n");

const shown = (route: SystemRoute | undefined): unknown =>
  route && { ...(route.problem ? { problem: route.problem } : {}), https: route.https?.href, http: route.http?.href };

describe("what macOS says", () => {
  it("is no proxy when none is switched on, whatever one network interface had", () => {
    expect(scutilRoute(scutil([]))).toBeUndefined();
    expect(scutilRoute(scutil(["HTTPSEnable : 0", "HTTPSProxy : old.example", "HTTPSPort : 8080"]))).toBeUndefined();
    expect(scutilRoute(scutil([], ["HTTPSEnable : 1", "HTTPSProxy : wifi.example", "HTTPSPort : 8080"]))).toBeUndefined();
  });

  it("is a proxy per kind of address, and the SOCKS one for the kind that has none", () => {
    const https = ["HTTPSEnable : 1", "HTTPSProxy : secure.example", "HTTPSPort : 8443"];
    const plain = ["HTTPEnable : 1", "HTTPProxy : plain.example", "HTTPPort : 8080"];
    const socks = ["SOCKSEnable : 1", "SOCKSProxy : 127.0.0.1", "SOCKSPort : 7891"];
    expect(shown(scutilRoute(scutil([...https, ...plain])))).toEqual({ https: "http://secure.example:8443/", http: "http://plain.example:8080/" });
    expect(shown(scutilRoute(scutil(https)))).toEqual({ https: "http://secure.example:8443/", http: undefined });
    expect(shown(scutilRoute(scutil([...https, ...socks])))).toEqual({ https: "http://secure.example:8443/", http: "socks5://127.0.0.1:7891" });
    expect(shown(scutilRoute(scutil(socks)))).toEqual({ https: "socks5://127.0.0.1:7891", http: "socks5://127.0.0.1:7891" });
  });

  it("keeps the hosts to reach directly", () => {
    const route = scutilRoute(scutil(["HTTPEnable : 1", "HTTPProxy : p.example", "HTTPPort : 8080", "ExcludeSimpleHostnames : 1"]))!;
    expect(route.direct).toEqual(["*.local", "169.254/16", "intranet.corp:8443"]);
    expect(route.plainNamesDirect).toBe(true);
  });

  it("cannot be followed with a script or automatic discovery, or a proxy without an address", () => {
    const proxy = ["HTTPEnable : 1", "HTTPProxy : p.example", "HTTPPort : 8080"];
    for (const automatic of ["ProxyAutoConfigEnable : 1", "ProxyAutoDiscoveryEnable : 1"]) {
      expect(scutilRoute(scutil([automatic]))).toMatchObject({ problem: SYSTEM_PROXY_AUTOMATIC, where: "macOS network settings" });
      expect(shown(scutilRoute(scutil([...proxy, automatic])))).toEqual({ problem: SYSTEM_PROXY_AUTOMATIC, https: undefined, http: undefined });
    }
    expect(scutilRoute(scutil(["HTTPEnable : 1"]))).toMatchObject({ problem: SYSTEM_PROXY_UNREAD });
  });
});

describe("what Windows says", () => {
  const on: [string, string] = ["REG_DWORD", "0x1"];
  const server = (data: string, more: Record<string, [string, string]> = {}): SystemRoute | undefined =>
    windowsRoute(reg({ ProxyEnable: on, ProxyServer: ["REG_SZ", data], ...more }));

  it("is no proxy when it is switched off", () => {
    expect(windowsRoute(reg({ ProxyEnable: ["REG_DWORD", "0x0"], ProxyServer: ["REG_SZ", "p.example:8080"] }))).toBeUndefined();
    expect(windowsRoute(reg({ User_Agent: ["REG_SZ", "x"] }))).toBeUndefined();
  });

  it("is one proxy for everything, or one per kind", () => {
    expect(shown(server("p.example:8080"))).toEqual({ https: "http://p.example:8080/", http: "http://p.example:8080/" });
    expect(shown(server("http=a.example:80;https=b.example:81"))).toEqual({ https: "http://b.example:81/", http: "http://a.example/" });
    expect(shown(server("http=a.example:8080"))).toEqual({ https: undefined, http: "http://a.example:8080/" });
    expect(shown(server("https=b.example:81;socks=socks5://s.example:1080"))).toEqual({ https: "http://b.example:81/", http: "socks5://s.example:1080" });
  });

  it("keeps the hosts to reach directly", () => {
    const route = server("p.example:8080", { ProxyOverride: ["REG_SZ", "*.corp.example;10.*;<local>"] })!;
    expect(route.direct).toEqual(["*.corp.example", "10.*"]);
    expect(route.plainNamesDirect).toBe(true);
    expect(server("p.example:8080")).toMatchObject({ direct: [], plainNamesDirect: false });
  });

  it("cannot be followed with a script, a SOCKS4 proxy, or one behind TLS", () => {
    expect(windowsRoute(reg({ AutoConfigURL: ["REG_SZ", "http://wpad.example/proxy.pac"] }))).toMatchObject({ problem: SYSTEM_PROXY_AUTOMATIC });
    expect(server("socks=s.example:1080")).toMatchObject({ problem: SYSTEM_PROXY_OTHER_KIND });
    expect(server("https://p.example:443")).toMatchObject({ problem: SYSTEM_PROXY_OTHER_KIND });
    expect(server("http://[broken")).toMatchObject({ problem: SYSTEM_PROXY_UNREAD });
    expect(windowsRoute(reg({ ProxyEnable: on }))).toMatchObject({ problem: SYSTEM_PROXY_UNREAD });
  });
});

describe("the hosts to reach directly", () => {
  const route = (direct: string[], plainNamesDirect = false): SystemRoute => ({ where: "x", direct, plainNamesDirect });
  it.each<[string, string, number, boolean]>([
    ["*.local", "printer.local", 80, true],
    ["*.local", "local", 80, false],
    ["*.local", "printer.local.example", 80, false],
    [".corp.example", "a.corp.example", 80, true],
    ["corp.example", "corp.example", 443, true],
    ["corp.example", "a.corp.example", 443, false],
    ["CORP.example", "Corp.Example.", 443, true],
    ["corp.example:8443", "corp.example", 8443, true],
    ["corp.example:8443", "corp.example", 443, false],
    ["https://corp.example", "corp.example", 443, true],
    ["10.*", "10.1.2.3", 80, true],
    ["10.*", "100.1.2.3", 80, false],
    ["169.254/16", "169.254.9.9", 80, true],
    ["169.254/16", "169.255.0.1", 80, false],
    ["192.168.0.0/16", "192.168.44.5", 80, true],
    ["192.168.0.0/16", "192.169.0.1", 80, false],
    ["192.168.0.0/16", "name.example", 80, false],
    ["0.0.0.0/0", "93.184.216.34", 80, true],
    ["10.0.0.0/99", "10.0.0.1", 80, false],
    ["[2606:4700::1]", "2606:4700::1", 443, true],
    ["[2606:4700::1]:8443", "[2606:4700::1]", 443, false],
    ["a.b", "axb", 80, false],
    ["*", "anything.example", 80, true],
  ])("%s and %s:%i: %s", (rule, host, port, direct) => {
    expect(systemGoesDirect(route([rule]), host, port)).toBe(direct);
  });

  it("names without a dot, when the settings say so", () => {
    expect(systemGoesDirect(route([], true), "intranet", 80)).toBe(true);
    expect(systemGoesDirect(route([], true), "a.example", 80)).toBe(false);
    expect(systemGoesDirect(route([], true), "2606:4700::1", 80)).toBe(false);
    expect(systemGoesDirect(route([]), "intranet", 80)).toBe(false);
  });
});

describe("the guard with the system's proxy", () => {
  let guard: GuardProxy | undefined;
  let site: http.Server;
  let SITE = 0;
  let proxy: Socks5Server;
  const others: Socks5Server[] = [];

  beforeEach(async () => {
    site = http.createServer((_req, res) => res.end("site"));
    SITE = await new Promise((r) => site.listen(0, "127.0.0.1", () => r((site.address() as net.AddressInfo).port)));
    proxy = await startSocks5Server({ dial: () => ({ host: "127.0.0.1", port: SITE }) });
    _setResolverForTests(async (host) => (host === "inside.test" ? ["10.0.0.5"] : [PUBLIC]));
  });
  afterEach(async () => {
    await guard?.close();
    guard = undefined;
    await Promise.all([proxy, ...others.splice(0)].map((p) => p.close()));
    site.closeAllConnections();
    await new Promise<void>((r) => site.close(() => r()));
  });

  const settings = (over: Partial<SystemRoute> = {}): SystemRoute => ({
    where: "macOS network settings",
    https: proxy.url,
    http: proxy.url,
    direct: [],
    plainNamesDirect: false,
    ...over,
  });
  const start = async (over: Partial<NetGuardPolicy> = {}): Promise<GuardProxy> => (guard = await startGuardProxy({ policy: { ...policyFromEnv(), ...over } }));

  async function plain(g: GuardProxy, url: string): Promise<{ status: number; body: string }> {
    const { hostname, port } = new URL(g.proxy.server);
    const auth = `Basic ${Buffer.from(`${g.proxy.username}:${g.proxy.password}`).toString("base64")}`;
    return new Promise((resolve, reject) => {
      http
        .get({ host: hostname, port, path: url, headers: { host: new URL(url).host, "proxy-authorization": auth }, agent: false }, (res) => {
          let body = "";
          res.on("data", (d) => (body += d)).on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on("error", reject);
    });
  }

  it("goes through it with the switch on, to the judged address, and refuses what it refused", async () => {
    vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", "1");
    _setSystemRouteForTests(settings());
    const g = await start();
    expect(await plain(g, "http://public.test/")).toEqual({ status: 200, body: "site" });
    expect((await plain(g, "http://inside.test/")).status).toBe(403);
    expect(proxy.asked).toEqual([`ip4 ${PUBLIC}:80`]);
    expect(g.failed).toEqual([]);
  });

  /** The requests that left directly, which in a test lead nowhere. */
  async function connectedTo(run: () => Promise<unknown>): Promise<string[]> {
    const real = net.Socket.prototype.connect;
    const direct: string[] = [];
    const spy = vi.spyOn(net.Socket.prototype, "connect").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      const [first] = (Array.isArray(args[0]) ? args[0] : args) as [{ host?: string; port?: number }];
      if (first?.host !== PUBLIC) return real.apply(this, args as never);
      direct.push(`${first.host}:${first.port}`);
      process.nextTick(() => this.destroy(new Error("not in a test")));
      return this;
    } as never);
    try {
      await run();
    } finally {
      spy.mockRestore();
    }
    return direct;
  }

  it("does not read the settings with the switch off, and connects as before", async () => {
    let read = 0;
    _setSystemRouteForTests(new Proxy(settings(), { get: (t, k) => (read++, Reflect.get(t, k)) }));
    for (const off of ["", "0", "true"]) {
      vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", off);
      const g = await start();
      expect(await connectedTo(() => plain(g, "http://public.test/"))).toEqual([`${PUBLIC}:80`]);
      await g.close();
    }
    expect(read).toBe(0);
    expect(proxy.asked).toEqual([]);
  });

  it("reaches directly what the settings or NO_PROXY except, and what has no proxy of its kind", async () => {
    vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", "1");
    vi.stubEnv("NO_PROXY", "excepted.example");
    expect(bypassesUpstream(policyFromEnv().upstream.noProxy, "excepted.example", 80)).toBe(true);
    _setSystemRouteForTests(settings({ direct: ["*.direct.example"], plainNamesDirect: true }));
    const g = await start();
    for (const host of ["excepted.example", "a.direct.example", "intranet"]) {
      expect(await connectedTo(() => plain(g, `http://${host}/`)), host).toEqual([`${PUBLIC}:80`]);
    }
    await g.close();
    _setSystemRouteForTests(settings({ http: undefined }));
    const other = await start();
    expect(await connectedTo(() => plain(other, "http://public.test/"))).toEqual([`${PUBLIC}:80`]);
    expect(proxy.asked).toEqual([]);
  });

  it("follows a proxy variable, and a persona's proxy, instead of the settings", async () => {
    vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", "1");
    _setSystemRouteForTests(settings({ problem: SYSTEM_PROXY_AUTOMATIC }));
    const other = await startSocks5Server({ dial: () => ({ host: "127.0.0.1", port: SITE }) });
    others.push(other);
    vi.stubEnv("HTTP_PROXY", other.url.href);
    expect((await plain(await start(), "http://public.test/")).status).toBe(200);
    await guard!.close();
    vi.stubEnv("HTTP_PROXY", "");
    guard = await startGuardProxy({ policy: policyFromEnv(), upstream: other.url });
    expect((await plain(guard, "http://public.test/")).status).toBe(200);
    expect(other.asked).toHaveLength(2);
    expect(proxy.asked).toEqual([]);
  });

  it.each([SYSTEM_PROXY_AUTOMATIC, SYSTEM_PROXY_UNREAD, SYSTEM_PROXY_OTHER_KIND])("refuses rather than go around a proxy that %s", async (problem) => {
    vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", "1");
    _setSystemRouteForTests({ where: "macOS network settings", direct: [], plainNamesDirect: false, problem });
    const g = await start();
    expect(await connectedTo(async () => expect((await plain(g, "http://public.test/")).status).toBe(502))).toEqual([]);
    expect(g.failed).toEqual([{ target: "http://public.test/", via: "in macOS network settings", from: "system", setIn: "macOS network settings", reason: problem }]);
    const notice = failedNotice(g.failed)!;
    expect(notice).toContain(`go through the proxy in macOS network settings, and it ${problem}, so this address was not reached`);
    expect(notice).toContain("Set HTTPS_PROXY and HTTP_PROXY to the proxy instead, or leave PIXELCHECK_USE_SYSTEM_PROXY unset");
  });

  it("names where a proxy that fails is set, and what a login needs", async () => {
    vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", "1");
    const locked = await startSocks5Server({ login: { user: "u", pass: "p" } });
    others.push(locked);
    _setSystemRouteForTests(settings({ http: locked.url }));
    const g = await start();
    expect((await plain(g, "http://public.test/")).status).toBe(502);
    const notice = failedNotice(g.failed)!;
    expect(notice).toContain(`the proxy socks5://127.0.0.1:${locked.port} (set in macOS network settings)`);
    expect(notice).toContain("PixelCheck does not read a login saved in the system's settings");
  });

  it("is read from this machine without an override", async () => {
    // Whatever this machine is set to: a route, or none.
    const route = await systemRoute();
    if (route) expect(route.where).toMatch(/settings$/);
  });
});

describe("a guarded run with the switch on", () => {
  const PERSONA = { id: "p" };
  const unit = { persona: PERSONA, urls: () => [], scenarioId: "s" };
  const guarded = async (): Promise<boolean> => currentNetGuard() !== undefined;
  beforeEach(() => {
    vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", "1");
    _setSystemProxyForTests({ where: "macOS network settings", address: "http://127.0.0.1:7890" });
  });

  it("is guarded although the system names a proxy, and has nothing to add", async () => {
    const at = new URL("http://127.0.0.1:7890");
    _setSystemRouteForTests({ where: "macOS network settings", http: at, https: at, direct: [], plainNamesDirect: false });
    for (const mode of ["auto", "on"] as const) {
      const run = await RunGuard.prepare(mode, [PERSONA]);
      expect(await run.run(unit, guarded), mode).toBe(true);
      expect(networkGuardLines(run.summary()), mode).toEqual([]);
    }
  });

  it("is not guarded when the guard cannot follow the settings, and says why", async () => {
    _setSystemRouteForTests({ where: "macOS network settings", direct: [], plainNamesDirect: false, problem: SYSTEM_PROXY_AUTOMATIC });
    const run = await RunGuard.prepare("auto", [PERSONA]);
    expect(await run.run(unit, guarded)).toBe(false);
    expect(networkGuardLines(run.summary()).join("\n")).toContain(`the proxy in macOS network settings ${SYSTEM_PROXY_AUTOMATIC}`);
    await expect(RunGuard.prepare("on", [PERSONA])).rejects.toBeInstanceOf(NetGuardUnavailableError);
  });
});
