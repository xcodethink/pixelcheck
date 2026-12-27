/**
 * Which pages WebKit opens behind the network guard
 * (src/core/net-guard/local-pages.ts): those of this machine and of the
 * hosts the user names, in every tab. tests/integration/other-browsers.test.ts
 * holds a real one to it.
 */
import { EventEmitter } from "node:events";
import type { BrowserContext, Request, Route } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BrowserArgumentError } from "../src/core/browser/browser-name.js";
import { keepWebKitLocal, LocalPages, refuseNotLocal } from "../src/core/net-guard/local-pages.js";
import { throwIfGuardRefused, untoldRefusals } from "../src/core/net-guard/navigation.js";
import { policyFromEnv } from "../src/core/net-guard/policy.js";
import type { GuardProxy } from "../src/core/net-guard/proxy.js";
import { currentNetGuard, newNetGuardScope, runInNetGuardScope, type NetGuardScope } from "../src/core/net-guard/scope.js";

afterEach(() => vi.unstubAllEnvs());

const pages = (hosts = ""): LocalPages => {
  vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", hosts);
  return new LocalPages(policyFromEnv());
};

describe("the pages WebKit opens", () => {
  it.each([
    "http://localhost:3000/",
    "http://127.0.0.1:8080/a?b=c",
    "http://127.8.8.8/",
    "https://[::1]:8443/",
    "http://app.localhost:3000/",
    // Belong to no site.
    "about:blank",
    "data:text/html,hello",
    "blob:http://localhost:3000/5f0c",
  ])("are those of this machine: %s", (url) => {
    expect(pages().allows(url)).toBe(true);
  });

  it.each(["https://shop.example/", "http://192.168.1.5/", "http://localhost.shop.example/", "http://notlocalhost/", "blob:https://shop.example/5f0c", "nonsense"])(
    "are no others: %s",
    (url) => {
      expect(pages().allows(url)).toBe(false);
    },
  );

  it("are those of the hosts the user names as well, on the port that is named", () => {
    const named = pages("preview.example, dev.example:8443, 10.0.0.5");
    expect(named.allows("https://preview.example/")).toBe(true);
    expect(named.allows("http://preview.example:9000/")).toBe(true);
    expect(named.allows("https://dev.example:8443/")).toBe(true);
    expect(named.allows("https://dev.example/")).toBe(false);
    expect(named.allows("http://10.0.0.5/")).toBe(true);
    expect(named.allows("https://sub.preview.example/")).toBe(false);
  });

  it("are not those of the whole private network because that is open", () => {
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "1");
    expect(pages().allows("http://192.168.1.5/")).toBe(false);
  });
});

/** `work` in the scope of one call. */
async function inCall<T>(work: () => T | Promise<T>): Promise<{ scope: NetGuardScope; result: T }> {
  vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "");
  const scope = newNetGuardScope(policyFromEnv());
  return { scope, result: await runInNetGuardScope(scope, async () => work()) };
}

describe("an address that is not one of them", () => {
  it("is refused with the reason and what to do, in one line that fits a reply", async () => {
    await inCall(() => {
      expect(() => refuseNotLocal("https://shop.example/")).toThrow(BrowserArgumentError);
      expect(() => refuseNotLocal("https://shop.example/")).toThrow(/^.{1,200}$/);
      expect(() => refuseNotLocal("https://shop.example/")).toThrow(/WebKit.*localhost.*PIXELCHECK_ALLOW_HOSTS.*gap.*cannot be closed.*SECURITY\.md.*leave out `browser`/);
      expect(() => refuseNotLocal("http://localhost:3000/")).not.toThrow();
    });
  });

  it("is opened where there is no guard, as in a script that uses the library", () => {
    expect(() => refuseNotLocal("https://shop.example/")).not.toThrow();
  });
});

/** What `keepWebKitLocal` uses of a context. */
class FakeContext extends EventEmitter {
  matches: (url: URL) => boolean = () => false;
  handler: (route: Route, request: Request) => Promise<void> = async () => undefined;
  scripts: Array<() => void> = [];
  constructor(private readonly name: string) {
    super();
  }
  browser = () => ({ browserType: () => ({ name: () => this.name }) });
  route = async (matches: FakeContext["matches"], handler: FakeContext["handler"]) => void Object.assign(this, { matches, handler });
  addInitScript = async (script: () => void) => void this.scripts.push(script);
  /** The browser asks for `url`: what becomes of the request. */
  async asks(url: string, from: "tab" | "new tab" | "frame" | "script"): Promise<string> {
    if (!this.matches(new URL(url))) return "sent";
    let became = "";
    const request = {
      url: () => url,
      isNavigationRequest: () => from !== "script",
      frame: () => {
        if (from === "new tab") throw new Error("Frame for this navigation request is not available");
        return { parentFrame: () => (from === "frame" ? {} : null) };
      },
    } as unknown as Request;
    const route = {
      fallback: async () => void (became = "sent"),
      abort: async (code: string) => void (became = code),
    } as unknown as Route;
    await this.handler(route, request);
    return became;
  }
}

class FakeTab extends EventEmitter {
  closed = false;
  frame = {};
  constructor(private at: string) {
    super();
  }
  url = () => this.at;
  mainFrame = () => this.frame;
  close = async () => void (this.closed = true);
}

describe("a context of WebKit", () => {
  const kept = async (name = "webkit") => {
    const context = new FakeContext(name);
    const { scope } = await inCall(() => keepWebKitLocal(context as unknown as BrowserContext));
    return { context, scope };
  };

  it("sends no request for a tab's page elsewhere, and those of what a page loads", async () => {
    const { context, scope } = await kept();
    expect(await context.asks("https://shop.example/", "tab")).toBe("aborted");
    expect(await context.asks("https://shop.example/a.js", "script")).toBe("sent");
    expect(await context.asks("https://shop.example/frame", "frame")).toBe("sent");
    expect(await context.asks("http://localhost:3000/", "tab")).toBe("sent");
    expect(untoldRefusals(scope.sites)).toEqual([
      "A page tried to go to a site that WebKit does not open, and was stopped: https://shop.example. " +
        "WebKit opens only pages on localhost and on hosts in PIXELCHECK_ALLOW_HOSTS: its network guard has a gap that cannot be closed (SECURITY.md).",
    ]);
    expect(untoldRefusals(scope.sites)).toEqual([]);
  });

  it("closes the empty tab that is left of a new one, and no other", async () => {
    const { context, scope } = await kept();
    const own = new FakeTab("");
    context.emit("page", own);
    expect(await context.asks("https://shop.example/", "new tab")).toBe("aborted");
    const left = new FakeTab("");
    const page = new FakeTab("http://localhost:3000/b");
    context.emit("page", page);
    context.emit("page", left);
    expect([own.closed, page.closed, left.closed]).toEqual([false, false, true]);
    expect(untoldRefusals(scope.sites)[0]).toContain("https://shop.example, in a new tab");
  });

  it("closes a new tab that a redirect took elsewhere, about which the browser does not ask", async () => {
    const { context, scope } = await kept();
    const tab = new FakeTab("https://shop.example/x");
    context.emit("page", tab);
    expect(tab.closed).toBe(true);
    expect(untoldRefusals(scope.sites)[0]).toMatch(/^A page went to a site that WebKit does not open, and was closed again: https:\/\/shop\.example, in a new tab\./);
  });

  it("has the guard reset an answer that is cut off, which it would take for whole", async () => {
    const started = async (name: string): Promise<number> => {
      let resets = 0;
      await inCall(() => {
        currentNetGuard()!.proxies.push({ resetWhenCut: () => void resets++ } as unknown as GuardProxy);
        return keepWebKitLocal(new FakeContext(name) as unknown as BrowserContext);
      });
      return resets;
    };
    expect([await started("webkit"), await started("firefox")]).toEqual([1, 0]);
  });

  it("gives its pages nothing that sends UDP, which would go past the guard", async () => {
    const { context } = await kept();
    const page = { RTCPeerConnection: 1, webkitRTCPeerConnection: 1, WebTransport: 1, fetch: 1 };
    for (const [name, value] of Object.entries(page)) vi.stubGlobal(name, value);
    try {
      for (const script of context.scripts) script();
      expect(Object.keys(page).filter((name) => name in globalThis)).toEqual(["fetch"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is left as it is outside a call, and so is every other browser", async () => {
    const free = new FakeContext("webkit");
    await keepWebKitLocal(free as unknown as BrowserContext);
    const { context, scope } = await kept("firefox");
    for (const c of [free, context]) expect([c.scripts, c.eventNames(), await c.asks("https://shop.example/", "tab")]).toEqual([[], [], "sent"]);
    expect(scope.sites).toBeUndefined();
  });

  it("says of a tab that an address was not opened there, and where it can be", async () => {
    const scope = newNetGuardScope(policyFromEnv());
    scope.sites = pages();
    const { gotoChecked } = await import("../src/core/net-guard/navigation.js");
    const tab = new FakeTab("http://localhost:3000/");
    const goes = (url: string) => {
      tab.emit("request", { isNavigationRequest: () => true, frame: () => tab.frame, url: () => url, redirectedFrom: () => null });
      throw new Error("page.goto: Blocked by Web Inspector");
    };
    const long = `https://${"a".repeat(60)}.example`;
    await runInNetGuardScope(scope, async () => {
      const opening = (to: string) => gotoChecked(Object.assign(tab, { goto: async () => goes(to) }) as never, "http://localhost:3000/login");
      await expect(opening("http://localhost:3000/login".replace("localhost:3000", "shop.example"))).rejects.toThrow(
        "Could not open http://localhost:3000/login: it led to http://shop.example, which WebKit does not open.\nDetail: ",
      );
      const direct = gotoChecked(Object.assign(tab, { goto: async () => goes(long) }) as never, long);
      await expect(direct).rejects.toThrow(/^Could not open .*: WebKit opens only pages on localhost and on hosts in PIXELCHECK_ALLOW_HOSTS\.\nDetail: .*add its host to PIXELCHECK_ALLOW_HOSTS.*leave out `browser`/);
      await expect(direct).rejects.toThrow(/^.{1,200}\n/);
      // The page is there and tries to go on.
      tab.emit("request", { isNavigationRequest: () => true, frame: () => tab.frame, url: () => long, redirectedFrom: () => null });
      await expect(throwIfGuardRefused(tab as never)).rejects.toThrow(/^The page tried to go to https:\/\/a+…?[^ ]*, which WebKit does not open, and was stopped\.\nDetail: The tab still has the page it had\. /);
    });
  });
});
