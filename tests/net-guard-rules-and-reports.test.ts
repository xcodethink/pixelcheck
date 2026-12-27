/**
 * The network guard's rules at their edges, and what its reports say: an
 * address that cannot be read is not let through, and a person reading a
 * report learns what was refused, how often, and what would open it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyHost } from "../src/core/net-guard/host-class.js";
import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { bypassesUpstream, ignoredHostsNote, normalHost, parseHostRule, writtenRules } from "../src/core/net-guard/policy.js";
import type { BlockedRequest } from "../src/core/net-guard/proxy.js";
import { networkGuardLines, refusalText, RunGuard } from "../src/core/net-guard/run-guard.js";
import { currentNetGuard, failedNotice, newNetGuardScope, recordAlsoIn, refusedBy, startScopedGuardProxy, runInNetGuardScope, closeScope } from "../src/core/net-guard/scope.js";
import { SeenRequests, watchRequests, type BrowserRequest } from "../src/core/net-guard/seen-requests.js";
import { _setSystemProxyForTests } from "../src/core/net-guard/system-proxy.js";
import { assertSafeUrl, assertSafeUrlResolved } from "../src/core/url-guard.js";
import { GUARD_RECORDS_KEPT } from "../src/core/net-guard/records.js";

const POLICY = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };

beforeEach(() => {
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy", "PIXELCHECK_ALLOW_HOSTS", "PIXELCHECK_ALLOW_PRIVATE", "PIXELCHECK_BLOCK_LOOPBACK"]) {
    vi.stubEnv(name, "");
  }
  _setSystemProxyForTests(null);
});
afterEach(() => {
  vi.unstubAllEnvs();
  _setSystemProxyForTests(undefined);
  _setResolverForTests(null);
});

describe("an address in brackets", () => {
  it.each(["[::1::2]", "[1:2]", "[zz::1]", "[::999.1.1.1]", "[1:2:3:4:5:6:7:8:9]", "[1:2:3:4::5:6:7:8:9]", "[::zz]", "[1:127.0.0.1]"])(
    "that cannot be read is not taken for a public one: %s",
    (host) => {
      expect(classifyHost(host)).toBe("private");
    },
  );

  it("is judged by the IPv4 address it carries, in every way of writing it", () => {
    expect(classifyHost("[::ffff:169.254.169.254]")).toBe("metadata");
    expect(classifyHost("[1:2:3:4:5:6:127.0.0.1]")).toBeNull();
    expect(classifyHost("[2002:a9fe:a9fe::]")).toBe("metadata");
    expect(classifyHost("[fe80::1%25en0]")).toBe("link-local");
    expect(classifyHost("256.1.1.1")).toBeNull();
  });
});

describe("the settings a person writes", () => {
  it("reads a host as an address bar does, or not at all", () => {
    expect(normalHost("  ")).toBeNull();
    expect(normalHost("Example.TEST.")).toBe("example.test");
    expect(normalHost("fd00::1")).toBe("[fd00::1]");
    expect(normalHost("bad host")).toBeNull();
    expect(parseHostRule(".")).toBeNull();
    expect(parseHostRule("a:b:c")).toBeNull();
    expect(writtenRules(["http://./", "not a url", "file:///etc/hosts", "https://app.test/"])).toEqual([
      { host: "app.test", port: 80 },
      { host: "app.test", port: 443 },
    ]);
  });

  it("takes a NO_PROXY entry with a port for that port only", () => {
    expect(bypassesUpstream(["corp.test:8080"], "corp.test", 8080)).toBe(true);
    expect(bypassesUpstream(["corp.test:8080"], "corp.test", 443)).toBe(false);
    expect(bypassesUpstream([":8080"], "corp.test", 443)).toBe(false);
  });

  it("names the entries it left out, a long one cut and at most five of them", () => {
    expect(ignoredHostsNote([])).toBeUndefined();
    expect(ignoredHostsNote(["a/b"])).toContain('has an entry that is not host or host:port and was ignored: "a/b".');
    const note = ignoredHostsNote([`x/${"y".repeat(80)}`, "b/", "c/", "d/", "e/", "f/", "g/"])!;
    expect(note).toContain("has entries that are not host or host:port and were ignored");
    expect(note).toContain(`"x/${"y".repeat(57)}…"`);
    expect(note).toContain('"e/" and 2 more.');
    expect(note).not.toContain("f/");
  });
});

describe("an address the tool does not open", () => {
  it("shortens a scheme a page made up", () => {
    expect(() => assertSafeUrl(`x${"y".repeat(40)}://host/`)).toThrow(/not "xy{18}…"\. Pass an http\(s\) URL\./);
  });

  it("is named with the address its name led to, and with the entry that opens that one alone", async () => {
    _setResolverForTests(async (host) => {
      if (host === "ll6.test") return ["fe80::1"];
      if (host === "ll4.test") return ["169.254.10.1"];
      if (host === "nas.test") return ["10.0.0.9"];
      return ["93.184.216.34"];
    });
    await expect(assertSafeUrlResolved("http://ll6.test/")).rejects.toThrow("PIXELCHECK_ALLOW_HOSTS=[fe80::1] ");
    await expect(assertSafeUrlResolved("http://ll4.test/")).rejects.toThrow("PIXELCHECK_ALLOW_HOSTS=169.254.10.1 ");
    const scope = newNetGuardScope({ ...POLICY, run: true, written: [] });
    await runInNetGuardScope(scope, async () => {
      await expect(assertSafeUrlResolved("http://ll6.test/")).rejects.toThrow("[fe80::1]:80");
      await expect(assertSafeUrlResolved("https://ll4.test/")).rejects.toThrow("169.254.10.1:443");
      await expect(assertSafeUrlResolved("http://nas.test:8080/")).rejects.toThrow("nas.test:8080");
    });
  });
});

describe("why a run refused an address", () => {
  const refused = (over: Partial<BlockedRequest>): string => refusalText({ target: "http://lan.test/x", cls: "private", address: "10.0.0.7", ...over });

  it("says which entry would open it", () => {
    expect(refused({})).toContain("refused http://lan.test (a private network address, resolved to 10.0.0.7)");
    expect(refused({})).toContain("lan.test:80");
    expect(refused({ target: "lan.test:443" })).toContain("lan.test:443");
    expect(refused({ rebound: true })).toContain("the name led to a public address earlier in the run");
  });

  it("names localhost for 0.0.0.0, and a link-local address itself, since the name does not open it", () => {
    expect(refused({ target: "http://0.0.0.0:3000/", cls: "unspecified", address: undefined })).toContain("localhost:3000");
    const linkLocal = refused({ cls: "link-local", address: "fe80::1" });
    expect(linkLocal).toContain("[fe80::1]:80");
    expect(linkLocal).not.toContain("lan.test:80");
  });

  it("names no entry where none would help", () => {
    expect(refused({ target: "http://169.254.169.254/latest", cls: "metadata", address: undefined })).toMatch(/Cloud metadata endpoints are never opened\.$/);
    expect(refused({ target: `http://${"a".repeat(60)}.${"b".repeat(40)}/` })).not.toContain("PIXELCHECK_ALLOW_HOSTS");
    expect(refused({ target: "http://bad host/" })).not.toContain("PIXELCHECK_ALLOW_HOSTS");
    vi.stubEnv("PIXELCHECK_BLOCK_LOOPBACK", "1");
    const held = refused({ target: "http://127.0.0.1:3000/", cls: "loopback", address: undefined });
    expect(held).toContain("refused by PIXELCHECK_BLOCK_LOOPBACK=1");
    expect(held).not.toContain("PIXELCHECK_ALLOW_HOSTS");
  });
});

describe("a run's report", () => {
  const persona = { id: "p1" };

  it("counts every refusal, lists twenty addresses, and says how many are not listed", async () => {
    const guard = await RunGuard.prepare("auto", [persona]);
    const { addGuardRecord } = await import("../src/core/net-guard/records.js");
    await guard.run({ persona, urls: () => ["http://app.test:3000/", "not a url"], scenarioId: "s1" }, async () => {
      for (let i = 0; i < GUARD_RECORDS_KEPT + 3; i++) {
        addGuardRecord(currentNetGuard()!.blocked, { target: `http://10.0.1.${i}/`, cls: "private" });
      }
      addGuardRecord(currentNetGuard()!.failed, { target: "site.test:443", via: "http://127.0.0.1:7890", from: "environment", reason: "did not answer" });
    });
    const summary = guard.summary()!;
    expect(summary.allowed).toEqual(["app.test:3000"]);
    expect(summary.requests_not_listed).toBe(3);
    const lines = networkGuardLines(summary);
    expect(lines).toContain(`and ${GUARD_RECORDS_KEPT - 20} more, listed in audit.json`);
    expect(lines).toContain("3 more requests were refused and are counted, not listed.");
    expect(lines.filter((l) => l.includes("in s1 with p1"))).toHaveLength(20);
    expect(lines.join("\n")).toContain("the proxy http://127.0.0.1:7890");
  });

  it("gives no advice where no entry would open what was refused", async () => {
    const guard = await RunGuard.prepare("auto", [persona]);
    await guard.run({ persona, urls: () => [], scenarioId: "s1" }, async () => {
      currentNetGuard()!.blocked.push({ target: "http://169.254.169.254/latest", cls: "metadata" });
    });
    const text = networkGuardLines(guard.summary()).join("\n");
    expect(text).toContain("made to an address PixelCheck does not open");
    expect(text).not.toContain("PIXELCHECK_ALLOW_HOSTS");
    expect(text).toMatch(/Cloud metadata endpoints are never opened\.$/);
  });
});

describe("what the guard could not carry", () => {
  it("is told to the call that is running as well, and to no call after it", async () => {
    const session = newNetGuardScope({ ...POLICY, upstream: { https: new URL("socks4://127.0.0.1:1"), http: new URL("socks4://127.0.0.1:1"), noProxy: [] } });
    const call = newNetGuardScope(POLICY);
    _setResolverForTests(async () => ["93.184.216.34"]);
    const guard = (await runInNetGuardScope(session, () => startScopedGuardProxy()))!;
    const ask = async (host: string): Promise<number> => {
      const http = await import("node:http");
      const { hostname, port } = new URL(guard.proxy.server);
      return new Promise((resolve, reject) => {
        const auth = `Basic ${Buffer.from(`${guard.proxy.username}:${guard.proxy.password}`).toString("base64")}`;
        http.get({ host: hostname, port, path: `http://${host}/`, headers: { host, "proxy-authorization": auth }, agent: false }, (res) => {
          res.resume().on("end", () => resolve(res.statusCode!));
        }).on("error", reject);
      });
    };
    try {
      const stop = recordAlsoIn(session, call);
      expect(await ask("one.test")).toBe(502);
      stop();
      expect(await ask("two.test")).toBe(502);
      expect(call.failed.map((f) => f.target)).toEqual(["http://one.test/"]);
      expect(session.failed.map((f) => f.target)).toEqual(["http://one.test/", "http://two.test/"]);
    } finally {
      await closeScope(session);
    }
  });

  it("is counted past the records that are kept", async () => {
    const { addGuardRecord, newGuardRecords } = await import("../src/core/net-guard/records.js");
    const records = (more: number) => {
      const list = newGuardRecords<Parameters<typeof failedNotice>[0][number]>();
      for (let i = 0; i < GUARD_RECORDS_KEPT + more; i++) {
        addGuardRecord(list, { target: `h${i}.test:443`, via: "http://127.0.0.1:7890", from: "environment", reason: "did not answer" });
      }
      return failedNotice(list)!;
    };
    expect(records(1)).toContain(`1 more request after the first ${GUARD_RECORDS_KEPT} did not get through the proxy; it is counted but not listed.`);
    expect(records(2)).toContain(`2 more requests after the first ${GUARD_RECORDS_KEPT} did not get through the proxy; they are counted but not listed.`);
  });

  it("finds a refused tunnel by the address of a page, and by that of a plain WebSocket", () => {
    const scope = newNetGuardScope(POLICY);
    scope.blocked.push({ target: "10.0.0.5:443", cls: "private" }, { target: "10.0.0.5:80", cls: "private" });
    expect(refusedBy(scope, "https://10.0.0.5/page")).toBe(scope.blocked[0]);
    expect(refusedBy(scope, "wss://10.0.0.5/live")).toBe(scope.blocked[0]);
    expect(refusedBy(scope, "ws://10.0.0.5/live")).toBe(scope.blocked[1]);
    expect(refusedBy(scope, "https://10.0.0.6/")).toBeUndefined();
    expect(refusedBy(scope, "nonsense")).toBeUndefined();
  });
});

describe("the browser's account of a request to this machine", () => {
  it("is kept for http and WebSocket addresses only, and by the hash of a long one", async () => {
    const seen = new SeenRequests((host) => host === "localhost");
    const long = `http://127.0.0.1:9000/${"x".repeat(400)}`;
    seen.note({ method: "GET", url: "data:text/plain,hi", referer: "http://localhost/", earlier: [] });
    seen.note({ method: "GET", url: `${long}#part`, referer: "http://localhost/", earlier: [] });
    seen.note({ method: "GET", url: "wss://127.0.0.1/live", referer: "http://localhost/", earlier: [] });
    expect(await seen.asksFor("GET", new URL(long), "cross-site")).toBe(true);
    expect(await seen.opensTunnel("127.0.0.1", 443)).toBe(true);
  });

  it("says which page asked, what sent it on, and whether it opens a tab or a frame", () => {
    const listeners: Record<string, (x: never) => void> = {};
    const page = { on: (event: string, fn: (x: never) => void) => (listeners[`page ${event}`] = fn) };
    const noted: BrowserRequest[] = [];
    watchRequests(
      { on: (event: string, fn: (x: never) => void) => (listeners[event] = fn), pages: () => [page] } as never,
      { note: (r: BrowserRequest) => noted.push(r) } as never,
    );
    const request = (over: Record<string, unknown> = {}) => ({
      method: () => "GET",
      url: () => "http://127.0.0.1:9000/b",
      headers: () => ({}),
      redirectedFrom: () => null,
      isNavigationRequest: () => false,
      frame: () => ({ parentFrame: () => null }),
      ...over,
    });
    const first = request({ url: () => "http://localhost:3000/a" });
    listeners.request!(request({ headers: () => ({ referer: "http://localhost:3000/" }), redirectedFrom: () => first }) as never);
    listeners.request!(request({ isNavigationRequest: () => true }) as never);
    listeners.request!(request({ isNavigationRequest: () => true, frame: () => ({ parentFrame: () => ({}) }) }) as never);
    listeners.request!(
      request({
        isNavigationRequest: () => true,
        frame: () => {
          throw new Error("Frame for this navigation request is not available");
        },
      }) as never,
    );
    listeners["page websocket"]!({ url: () => "ws://127.0.0.1:9000/live" } as never);
    const url = "http://127.0.0.1:9000/b";
    expect(noted).toEqual([
      { method: "GET", url, referer: "http://localhost:3000/", earlier: ["http://localhost:3000/a"] },
      { method: "GET", url, earlier: [], page: "tab" },
      { method: "GET", url, earlier: [], page: "frame" },
      { method: "GET", url, earlier: [], page: "tab" },
      { method: "GET", url: "ws://127.0.0.1:9000/live", earlier: [] },
    ]);
  });
});
