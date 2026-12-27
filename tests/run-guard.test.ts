/**
 * The network guard around each unit of a command-line run: when it is on,
 * what makes it stand aside and what it says then, which addresses it opens,
 * and what the run reports about the requests it refused.
 */
import * as http from "node:http";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { currentNetGuard, runWithNetGuard, startScopedGuardProxy } from "../src/core/net-guard/scope.js";
import { networkGuardLines, NetGuardUnavailableError, RunGuard } from "../src/core/net-guard/run-guard.js";
import { probeThroughGuard } from "../src/core/net-guard/probe.js";
import { _setSystemProxyForTests, parseGnomeProxy, parseScutil, parseWindowsProxy } from "../src/core/net-guard/system-proxy.js";
import { redirectOf, redirectTo } from "./helpers/redirects.js";

const PERSONA = { id: "p1" };
const unit = (urls: string[], persona: { id: string; proxy_env?: string } = PERSONA) => ({ persona, urls: () => urls, scenarioId: "s1" });
const guarded = async (): Promise<boolean> => currentNetGuard() !== undefined;

beforeEach(() => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "PIXELCHECK_ALLOW_HOSTS", "PIXELCHECK_ALLOW_PRIVATE", "PIXELCHECK_BLOCK_LOOPBACK"]) {
    vi.stubEnv(name, "");
  }
  _setSystemProxyForTests(null);
  _setResolverForTests(async (host) => {
    if (host === "myapp.test") return ["127.0.0.1"];
    if (host === "lan.test") return ["10.0.0.7"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  _setSystemProxyForTests(undefined);
  _setResolverForTests(null);
});

describe("when a run is guarded", () => {
  it("is on by default and with --guard, and off with --no-guard", async () => {
    for (const [mode, on] of [["auto", true], ["on", true], ["off", false]] as const) {
      const guard = await RunGuard.prepare(mode, [PERSONA]);
      expect(await guard.run(unit([]), guarded), mode).toBe(on);
      expect(guard.summary(), mode).toMatchObject({ status: on ? "on" : "off", blocked: [] });
      expect(networkGuardLines(guard.summary()), mode).toEqual([]);
    }
  });

  it("uses the guard that is there instead of a second one", async () => {
    const { scope, result } = runWithNetGuard({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } }, async () => {
      const guard = await RunGuard.prepare("off", [PERSONA]);
      const seen = await guard.run(unit(["http://10.0.0.5/"]), async () => currentNetGuard());
      return { seen, summary: guard.summary() };
    });
    const { seen, summary } = await result;
    expect(seen).toBe(scope);
    expect(scope.policy.written).toBeUndefined();
    expect(summary).toBeUndefined();
  });

  it("stands aside for a persona whose proxy it cannot forward through, and says so", async () => {
    for (const proxy of ["socks4://127.0.0.1:1080", "https://proxy.example:8443"]) {
      vi.stubEnv("PROXY_JP", proxy);
      const jp = { id: "jp", proxy_env: "PROXY_JP" };
      const guard = await RunGuard.prepare("auto", [PERSONA, jp]);
      expect(await guard.run(unit([], jp), guarded)).toBe(false);
      expect(await guard.run(unit([]), guarded)).toBe(true);
      const summary = guard.summary()!;
      expect(summary.status).toBe("partial");
      const text = networkGuardLines(summary).join("\n");
      expect(text).toContain("persona jp");
      expect(text).toContain("PROXY_JP");
      expect(text).toContain("without the network guard");
      expect(text).toContain("--guard");
      await expect(RunGuard.prepare("on", [PERSONA, jp])).rejects.toBeInstanceOf(NetGuardUnavailableError);
    }
  });

  it("keeps the guard for a persona with an http:// proxy", async () => {
    vi.stubEnv("PROXY_US", "http://proxy.example:3128");
    vi.stubEnv("ALL_PROXY", "https://127.0.0.1:1080");
    const us = { id: "us", proxy_env: "PROXY_US" };
    const guard = await RunGuard.prepare("on", [us]);
    expect(await guard.run(unit([], us), guarded)).toBe(true);
  });

  it("stands aside for a proxy variable it cannot use, and names it", async () => {
    for (const [name, value] of [["ALL_PROXY", "socks4://127.0.0.1:7891"], ["HTTPS_PROXY", "https://proxy.example"], ["HTTP_PROXY", "http://a:99999"]] as const) {
      vi.stubEnv(name, value);
      const guard = await RunGuard.prepare("auto", [PERSONA]);
      expect(await guard.run(unit([]), guarded), name).toBe(false);
      const text = networkGuardLines(guard.summary()).join("\n");
      expect(text, name).toContain(name);
      await expect(RunGuard.prepare("on", [PERSONA]), name).rejects.toThrow(name);
      vi.stubEnv(name, "");
    }
  });

  it("does not put a proxy's login into a message", async () => {
    vi.stubEnv("ALL_PROXY", "https://user:hunter2@127.0.0.1:7891");
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    await guard.run(unit([]), guarded);
    expect(JSON.stringify(guard.summary())).not.toContain("hunter2");
    const err = await RunGuard.prepare("on", [PERSONA]).catch((e: unknown) => e as Error);
    expect(String(err)).not.toContain("hunter2");
  });
});

describe("a system proxy", () => {
  it("turns the guard off by default, since the browser would no longer use that proxy, and says how to have both", async () => {
    _setSystemProxyForTests({ where: "macOS network settings", address: "http://127.0.0.1:7890" });
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    expect(await guard.run(unit([]), guarded)).toBe(false);
    const text = networkGuardLines(guard.summary()).join("\n");
    expect(text).toContain("macOS network settings");
    expect(text).toContain("HTTPS_PROXY=http://127.0.0.1:7890");
    expect(guard.summary()!.status).toBe("off");
  });

  it("is passed by with --guard, which is said", async () => {
    _setSystemProxyForTests({ where: "Windows Internet settings" });
    const guard = await RunGuard.prepare("on", [PERSONA]);
    expect(await guard.run(unit([]), guarded)).toBe(true);
    expect(networkGuardLines(guard.summary()).join("\n")).toMatch(/connects directly.*Windows Internet settings/s);
  });

  it("does not matter when a proxy variable is set, or with --no-guard", async () => {
    _setSystemProxyForTests({ where: "macOS network settings", address: "http://127.0.0.1:7890" });
    const off = await RunGuard.prepare("off", [PERSONA]);
    await off.run(unit([]), guarded);
    expect(networkGuardLines(off.summary())).toEqual([]);
    vi.stubEnv("HTTPS_PROXY", "http://127.0.0.1:7890");
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    expect(await guard.run(unit([]), guarded)).toBe(true);
  });

  it("is read from what each system prints", () => {
    expect(parseScutil("<dictionary> {\n  ExceptionsList : <array> {\n    0 : *.local\n  }\n  FTPPassive : 1\n}\n")).toBeUndefined();
    expect(parseScutil("<dictionary> {\n  HTTPEnable : 0\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n}\n")).toBeUndefined();
    expect(parseScutil("<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 7890\n  HTTPSProxy : 127.0.0.1\n  SOCKSEnable : 1\n}\n")).toEqual({
      where: "macOS network settings",
      address: "http://127.0.0.1:7890",
    });
    expect(parseScutil("<dictionary> {\n  SOCKSEnable : 1\n  SOCKSPort : 7891\n  SOCKSProxy : 127.0.0.1\n}\n")).toEqual({ where: "macOS network settings" });
    expect(parseScutil("<dictionary> {\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://wpad/x.pac\n}\n")).toEqual({ where: "macOS network settings" });

    const reg = (enable: string, server: string, pac = ""): string =>
      `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    ${enable}\r\n    ProxyServer    REG_SZ    ${server}\r\n${pac ? `    AutoConfigURL    REG_SZ    ${pac}\r\n` : ""}`;
    expect(parseWindowsProxy(reg("0x0", "127.0.0.1:7890"))).toBeUndefined();
    expect(parseWindowsProxy(reg("0x1", "127.0.0.1:7890"))).toEqual({ where: "Windows Internet settings", address: "http://127.0.0.1:7890" });
    expect(parseWindowsProxy(reg("0x1", "http=10.1.1.1:80;https=10.1.1.1:443"))).toEqual({ where: "Windows Internet settings", address: "http://10.1.1.1:443" });
    expect(parseWindowsProxy(reg("0x1", "socks=10.1.1.1:1080"))).toEqual({ where: "Windows Internet settings" });
    expect(parseWindowsProxy(reg("0x0", "", "http://wpad/x.pac"))).toEqual({ where: "Windows Internet settings" });

    expect(parseGnomeProxy("'none'\n")).toBeUndefined();
    expect(parseGnomeProxy("'manual'\n")).toEqual({ where: "GNOME network settings" });
    expect(parseGnomeProxy("'auto'\n")).toEqual({ where: "GNOME network settings" });
  });
});

describe("what a run opens and reports", () => {
  let server: http.Server;
  let port: number;
  beforeEach(async () => {
    server = http.createServer((req, res) => {
      const to = redirectOf(req.url);
      if (to) res.writeHead(302, { location: to }).end();
      else if (req.url === "/loop") res.writeHead(302, { location: "/loop" }).end();
      else if (req.url === "/missing") res.writeHead(404).end("no");
      else res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as net.AddressInfo).port;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  const probe = (url: string) => probeThroughGuard(url, { headers: {}, timeoutMs: 5000 });

  it("opens what the user wrote, and what PIXELCHECK_ALLOW_HOSTS names with a port to any request", async () => {
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    expect(await guard.run(unit([`http://myapp.test:${port}/`]), () => probe(`http://myapp.test:${port}/`))).toMatchObject({ status: 200 });
    expect(await guard.run(unit([]), () => probe(`http://myapp.test:${port}/`))).toMatchObject({ refused: expect.stringContaining("this machine") });
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", `myapp.test:${port}`);
    const again = await RunGuard.prepare("auto", [PERSONA]);
    expect(await again.run(unit([]), () => probe(`http://myapp.test:${port}/`))).toMatchObject({ status: 200 });
  });

  it("follows redirects and judges each address on the way", async () => {
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    const start = `http://localhost:${port}/`;
    const go = (to: string) => guard.run(unit([start]), () => probe(`${start}?to=${redirectTo(to)}`));
    expect(await go("/")).toEqual({ status: 200 });
    expect(await go("/missing")).toEqual({ status: 404 });
    for (const to of ["http://169.254.169.254/latest/meta-data/", "http://10.0.0.5/", "http://lan.test/", "https://10.0.0.5/", "http://localhost:1/", "https://localhost:1/"]) {
      expect(await go(to), to).toEqual({ refused: expect.any(String) });
    }
    expect(await go("http://169.254.169.254/")).toEqual({ refused: expect.stringContaining("cloud metadata") });
    expect(await go("http://lan.test:8080/")).toEqual({ refused: expect.stringContaining("PIXELCHECK_ALLOW_HOSTS=lan.test:8080") });
  });

  it("fails as a request does when nothing answers, and stops at a redirect loop", async () => {
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    await expect(guard.run(unit(["http://localhost:1/"]), () => probe("http://localhost:1/"))).rejects.toThrow(/localhost:1/);
    await expect(guard.run(unit(["http://nowhere.test/"]), () => probe("http://nowhere.test/"))).rejects.toThrow(/resolve/);
    const loop = `http://localhost:${port}/loop`;
    await expect(guard.run(unit([loop]), () => probe(loop))).rejects.toThrow(`localhost:${port} redirected more than 20 times`);
  });

  it("names each refused address once per unit, with what it is, how often, where, and how to allow it", async () => {
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    await guard.run(unit([]), async () => {
      for (const path of ["/a?token=secret", "/b", "/c"]) await probe(`http://10.0.0.5:8080${path}`);
      await probe("http://lan.test/");
      await probe("http://169.254.169.254/latest/");
    });
    const summary = guard.summary()!;
    expect(summary.blocked).toEqual([
      { address: "http://10.0.0.5:8080", reason: "a private network address", requests: 3, allow_hosts_entry: "10.0.0.5:8080", scenario_id: "s1", persona_id: "p1" },
      { address: "http://lan.test", reason: "a private network address", resolved_to: "10.0.0.7", requests: 1, allow_hosts_entry: "lan.test:80", scenario_id: "s1", persona_id: "p1" },
      { address: "http://169.254.169.254", reason: "a cloud metadata endpoint", requests: 1, scenario_id: "s1", persona_id: "p1" },
    ]);
    expect(JSON.stringify(summary)).not.toContain("secret");
    const text = networkGuardLines(summary).join("\n");
    expect(text).toContain("http://10.0.0.5:8080 (a private network address), 3 requests, in s1 with p1");
    expect(text).toContain("not counted as problems of the page");
    expect(text).toContain("PIXELCHECK_ALLOW_HOSTS=10.0.0.5:8080,lan.test:80");
    expect(text).toContain("--no-guard");
    expect(text).toContain("Cloud metadata endpoints are never opened");
    expect(text).not.toMatch(/MCP|this call/);
  });

  it("closes the unit's guard proxies, and reports a unit that threw", async () => {
    const guard = await RunGuard.prepare("auto", [PERSONA]);
    let at = 0;
    await expect(
      guard.run(unit([]), async () => {
        const proxy = (await startScopedGuardProxy())!;
        at = Number(new URL(proxy.proxy.server).port);
        await probe("http://10.0.0.5/");
        throw new Error("the unit crashed");
      }),
    ).rejects.toThrow("the unit crashed");
    expect(guard.summary()!.blocked).toHaveLength(1);
    await expect(new Promise((resolve, reject) => net.connect(at, "127.0.0.1").on("connect", resolve).on("error", reject))).rejects.toThrow(/ECONNREFUSED/);
  });
});
