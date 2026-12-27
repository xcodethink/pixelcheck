/**
 * Where the network settings of this machine are read, on each system: the
 * tool that is asked, and what a run and the guard make of its answer or of
 * none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What each tool prints; one that is not here cannot be started. */
let prints: Record<string, string> = {};
const asked: string[][] = [];
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: (file: string, args: string[], _options: object, done: (err: Error | null, out: string) => void) => {
    asked.push([file, ...args]);
    const text = prints[file];
    if (text === undefined) done(Object.assign(new Error(`spawn ${file} ENOENT`), { code: "ENOENT" }), "");
    else done(null, text);
  },
}));

const { networkGuardLines, RunGuard } = await import("../src/core/net-guard/run-guard.js");
const { SYSTEM_PROXY_ELSEWHERE, SYSTEM_PROXY_UNREAD, systemProxy, systemRoute, systemUpstream, systemGoesDirect, windowsRoute, parseWindowsProxy, parseScutil } =
  await import("../src/core/net-guard/system-proxy.js");

const SCUTIL = "/usr/sbin/scutil";
const mac = (...lines: string[]): string => ["<dictionary> {", ...lines.map((l) => `  ${l}`), "}", ""].join("\n");
const windows = (values: Record<string, string>): string =>
  ["", "HKEY_CURRENT_USER\\Software\\...", ...Object.entries(values).map(([k, v]) => `    ${k}    ${k === "ProxyEnable" ? "REG_DWORD" : "REG_SZ"}    ${v}`), ""].join("\r\n");
const onSystem = (platform: NodeJS.Platform): void => void vi.stubGlobal("process", new Proxy(process, { get: (t, k) => (k === "platform" ? platform : Reflect.get(t, k)) }));

beforeEach(() => {
  prints = {};
  asked.length = 0;
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "PIXELCHECK_USE_SYSTEM_PROXY", "XDG_CURRENT_DESKTOP"]) {
    vi.stubEnv(name, "");
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const unit = { persona: { id: "p1" }, urls: () => [], scenarioId: "s1" };
/** What a run says about its guard on this system, and whether it had one. */
async function run(): Promise<{ status: string; text: string }> {
  const guard = await RunGuard.prepare("auto", [unit.persona]);
  await guard.run(unit, async () => undefined);
  const summary = guard.summary()!;
  return { status: summary.status, text: networkGuardLines(summary).join("\n") };
}

describe("a run on a machine whose network settings name a proxy", () => {
  it("macOS: stands aside and names the proxy to set", async () => {
    onSystem("darwin");
    prints[SCUTIL] = mac("HTTPSEnable : 1", "HTTPSProxy : 127.0.0.1", "HTTPSPort : 7890");
    const { status, text } = await run();
    expect(status).toBe("off");
    expect(text).toContain("through the proxy in macOS network settings");
    expect(text).toContain("HTTPS_PROXY=http://127.0.0.1:7890");
    expect(asked).toEqual([[SCUTIL, "--proxy"]]);
  });

  it("Windows: stands aside and names the proxy to set", async () => {
    onSystem("win32");
    prints.reg = windows({ ProxyEnable: "0x1", ProxyServer: "proxy.corp:8080" });
    const { status, text } = await run();
    expect(status).toBe("off");
    expect(text).toContain("through the proxy in Windows Internet settings");
    expect(text).toContain("HTTPS_PROXY=http://proxy.corp:8080");
    expect(asked[0]!.slice(0, 2)).toEqual(["reg", "query"]);
  });

  it("GNOME: stands aside, and asks no other desktop", async () => {
    onSystem("linux");
    prints.gsettings = "'manual'\n";
    expect((await run()).status).toBe("on");
    expect(asked).toEqual([]);
    vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME");
    const { status, text } = await run();
    expect(status).toBe("off");
    expect(text).toContain("through the proxy in GNOME network settings");
    prints.gsettings = "'none'\n";
    expect((await run()).status).toBe("on");
  });

  it("keeps the guard when the settings cannot be read, or name none", async () => {
    for (const [platform, tool, none] of [
      ["darwin", SCUTIL, mac("HTTPSEnable : 0")],
      ["win32", "reg", windows({ MigrateProxy: "0x1" })],
    ] as const) {
      onSystem(platform);
      delete prints[tool];
      expect((await run()).status, `${platform}, unread`).toBe("on");
      prints[tool] = none;
      expect((await run()).status, `${platform}, none`).toBe("on");
    }
  });
});

describe("PIXELCHECK_USE_SYSTEM_PROXY=1", () => {
  const upstream = async (tunnel: boolean, host = "site.test"): Promise<string | undefined> => {
    const route = await systemRoute();
    return route && systemUpstream(route, tunnel, host, tunnel ? 443 : 80)?.href;
  };

  it("macOS: takes https and http requests through the proxy set for each", async () => {
    onSystem("darwin");
    prints[SCUTIL] = mac("HTTPSEnable : 1", "HTTPSProxy : 127.0.0.1", "HTTPSPort : 7890", "HTTPEnable : 1", "HTTPProxy : ::1", "HTTPPort : 7891");
    expect(await upstream(true)).toBe("http://127.0.0.1:7890/");
    expect(await upstream(false)).toBe("http://[::1]:7891/");
  });

  it("Windows: takes only the requests a proxy is set for through one, and the others directly", async () => {
    onSystem("win32");
    prints.reg = windows({ ProxyEnable: "0x1", ProxyServer: "https=proxy.corp:8443", ProxyOverride: "*.corp;<local>" });
    expect(await upstream(true)).toBe("http://proxy.corp:8443/");
    expect(await upstream(false)).toBeUndefined();
    expect(await upstream(true, "wiki.corp")).toBeUndefined();
    expect(await upstream(true, "intranet")).toBeUndefined();
  });

  it("does not go round settings it could not read, and says where they are", async () => {
    for (const [platform, where] of [["darwin", "macOS network settings"], ["win32", "Windows Internet settings"]] as const) {
      onSystem(platform);
      const route = await systemRoute();
      expect(route, platform).toMatchObject({ where, problem: SYSTEM_PROXY_UNREAD });
      expect(systemUpstream(route!, true, "site.test", 443)!.protocol, platform).toBe("pixelcheck-system:");
    }
    vi.stubEnv("PIXELCHECK_USE_SYSTEM_PROXY", "1");
    onSystem("darwin");
    const { status, text } = await run();
    expect(status).toBe("off");
    expect(text).toContain(`the proxy in macOS network settings ${SYSTEM_PROXY_UNREAD}`);
  });

  it("elsewhere: says that a desktop's settings were not read, and does nothing without a desktop", async () => {
    onSystem("linux");
    expect(await systemRoute()).toBeUndefined();
    vi.stubEnv("XDG_CURRENT_DESKTOP", "Unity");
    prints.gsettings = "'auto'\n";
    expect(await systemRoute()).toMatchObject({ where: "GNOME network settings", problem: SYSTEM_PROXY_ELSEWHERE });
    expect(await systemProxy()).toEqual({ where: "GNOME network settings" });
  });
});

describe("settings that name a proxy in a way that cannot be copied into HTTPS_PROXY", () => {
  it("are named without an address", () => {
    const here = { where: "macOS network settings" };
    expect(parseScutil(mac("HTTPSEnable : 1"))).toEqual(here);
    expect(parseScutil(mac("HTTPSEnable : 1", "HTTPSProxy : bad host", "HTTPSPort : 1"))).toEqual(here);
    expect(parseScutil(mac("HTTPEnable : 1", "HTTPProxy : proxy.corp", "HTTPPort : 3128", "ProxyAutoConfigEnable : 1"))).toEqual(here);
    expect(parseScutil(mac("HTTPEnable : 1", "HTTPProxy : proxy.corp"))).toEqual({ ...here, address: "http://proxy.corp" });
    const there = { where: "Windows Internet settings" };
    expect(parseWindowsProxy(windows({ ProxyEnable: "0x1" }))).toEqual(there);
    expect(parseWindowsProxy(windows({ ProxyEnable: "0x1", ProxyServer: "socks=127.0.0.1:1080" }))).toEqual(there);
    expect(parseWindowsProxy(windows({ AutoConfigURL: "http://corp/proxy.pac" }))).toEqual(there);
    expect(windowsRoute(windows({ ProxyEnable: "0x1" }))).toMatchObject({ problem: SYSTEM_PROXY_UNREAD });
    expect(windowsRoute(windows({ ProxyEnable: "0x1", ProxyServer: "http://bad host:1" }))).toMatchObject({ problem: SYSTEM_PROXY_UNREAD });
  });

  it("compares a host with a range only when it is an address, and with a rule that is no range by its text", () => {
    const route = { where: "x", direct: ["10.0.0.0/8", "0.0.0.0/33", "[fd00::1]:8080", "http://host.corp"], plainNamesDirect: false };
    expect(systemGoesDirect(route, "10.9.9.9", 80)).toBe(true);
    expect(systemGoesDirect(route, "11.0.0.1", 80)).toBe(false);
    expect(systemGoesDirect(route, "10.example.test", 80)).toBe(false);
    expect(systemGoesDirect(route, "[fd00::1]", 8080)).toBe(true);
    expect(systemGoesDirect(route, "[fd00::1]", 80)).toBe(false);
    expect(systemGoesDirect(route, "HOST.corp.", 80)).toBe(true);
  });
});
