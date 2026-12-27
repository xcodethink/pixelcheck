/**
 * A guard scope that outlasts one tool call: a browser that stays open
 * keeps its guard, and each call that uses it is told only what the guard
 * refused during that call.
 */
import { EventEmitter } from "node:events";
import * as http from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { SiteScope } from "../src/core/session/site-scope.js";
import { followPage, gotoChecked, GuardRefusedPageError, throwIfGuardRefused } from "../src/core/net-guard/navigation.js";
import { policyFromEnv } from "../src/core/net-guard/policy.js";
import type { GuardProxy } from "../src/core/net-guard/proxy.js";
import {
  closeScope,
  currentNetGuard,
  newNetGuardScope,
  recordAlsoIn,
  runInNetGuardScope,
  runWithNetGuard,
  startScopedGuardProxy,
  type NetGuardScope,
} from "../src/core/net-guard/scope.js";

const open: NetGuardScope[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map(closeScope));
});

async function lasting(): Promise<{ scope: NetGuardScope; proxy: GuardProxy }> {
  const scope = newNetGuardScope(policyFromEnv());
  open.push(scope);
  const proxy = await runInNetGuardScope(scope, () => startScopedGuardProxy());
  return { scope, proxy: proxy! };
}

/** Ask the guard for a plain http URL, and return the status it answers. */
function ask(proxy: GuardProxy, url: string): Promise<number> {
  const { hostname, port } = new URL(proxy.proxy.server);
  const login = Buffer.from(`${proxy.proxy.username}:${proxy.proxy.password}`).toString("base64");
  return new Promise((resolve, reject) => {
    http
      .get({ hostname, port, path: url, headers: { "proxy-authorization": `Basic ${login}` } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      })
      .on("error", reject);
  });
}

describe("a guard scope used by several calls", () => {
  it("is the current guard of what runs in it, also inside another call's guard", () => {
    const scope = newNetGuardScope(policyFromEnv());
    const outer = runWithNetGuard(policyFromEnv(), () => {
      const inner = runInNetGuardScope(scope, () => currentNetGuard());
      return { inner, after: currentNetGuard() };
    });
    expect(outer.result.inner).toBe(scope);
    expect(outer.result.after).toBe(outer.scope);
  });

  it("records a refusal in the call that is attached, and only there and in itself", async () => {
    const { scope, proxy } = await lasting();
    const first = newNetGuardScope(policyFromEnv());
    const second = newNetGuardScope(policyFromEnv());

    const detach = recordAlsoIn(scope, first);
    expect(await ask(proxy, "http://10.0.0.1/first")).toBe(403);
    detach();
    expect(await ask(proxy, "http://10.0.0.1/between")).toBe(403);
    recordAlsoIn(scope, second);
    expect(await ask(proxy, "http://10.0.0.1/second")).toBe(403);

    const paths = (s: NetGuardScope) => s.blocked.map((b) => new URL(b.target).pathname);
    expect(paths(first)).toEqual(["/first"]);
    expect(paths(second)).toEqual(["/second"]);
    expect(paths(scope)).toEqual(["/first", "/between", "/second"]);
  });

  it("still names what a call was refused after the scope's own list is full", async () => {
    const { scope, proxy } = await lasting();
    for (let i = 0; i < 60; i++) await ask(proxy, `http://10.0.0.1/${i}`);
    expect(scope.blocked).toHaveLength(50);
    const call = newNetGuardScope(policyFromEnv());
    recordAlsoIn(scope, call);
    await ask(proxy, "http://192.168.7.7/late");
    expect(call.blocked).toMatchObject([{ target: "http://192.168.7.7/late", cls: "private" }]);
  });

  it("detaching an earlier call does not detach the one that followed it", async () => {
    const { scope, proxy } = await lasting();
    const detachFirst = recordAlsoIn(scope, newNetGuardScope(policyFromEnv()));
    const second = newNetGuardScope(policyFromEnv());
    recordAlsoIn(scope, second);
    detachFirst();
    await ask(proxy, "http://10.0.0.1/second");
    expect(second.blocked).toHaveLength(1);
  });
});

/** The parts of a Playwright page the navigation watch uses. */
class FakePage extends EventEmitter {
  frame = { url: () => this.at };
  went: string[] = [];
  closed = false;
  constructor(private at = "http://shop.example/cart") {
    super();
  }
  mainFrame() {
    return this.frame;
  }
  async close() {
    this.closed = true;
  }
  /** Another page is there now, which nobody was asked about. */
  opens(url: string) {
    this.at = url;
    this.emit("framenavigated", this.frame);
  }
  url() {
    return this.at;
  }
  async goto(url: string) {
    this.went.push(url);
    this.at = url;
    return null;
  }
  /** The browser opens `url` at the top level, and gets the guard's own answer. */
  navigate(url: string, headers: Record<string, string>) {
    const request = {
      isNavigationRequest: () => true,
      frame: () => this.frame,
      url: () => url,
      redirectedFrom: () => null,
    };
    this.emit("request", request);
    this.emit("response", { url: () => url, headers: () => headers, request: () => request });
  }
}

describe("a page that was not opened by the call", () => {
  it("is followed, so a refused navigation of it is not read as a page", async () => {
    const { scope, proxy } = await lasting();
    const page = new FakePage();
    await runInNetGuardScope(scope, async () => {
      followPage(page as never);
      await ask(proxy, "http://10.0.0.1/admin");
      page.navigate("http://10.0.0.1/admin", { "x-pixelcheck-blocked": "private" });
      await expect(throwIfGuardRefused(page as never)).rejects.toBeInstanceOf(GuardRefusedPageError);
    });
    // Left, so that nothing reads the guard's answer as the site's page.
    expect(page.went).toEqual(["about:blank"]);
  });

  it("keeps a refusal that came between two calls for the next one", async () => {
    const { scope, proxy } = await lasting();
    const page = new FakePage();
    await runInNetGuardScope(scope, () => gotoChecked(page as never, "http://shop.example/"));
    await ask(proxy, "http://10.0.0.1/admin");
    page.navigate("http://10.0.0.1/admin", { "x-pixelcheck-blocked": "private" });
    await runInNetGuardScope(scope, async () => {
      followPage(page as never);
      await expect(throwIfGuardRefused(page as never)).rejects.toThrow("Could not open http://shop.example/");
    });
  });

  it("is known as refused when it was opened as a new tab, whose answer came before the tab was known", async () => {
    const { scope, proxy } = await lasting();
    await ask(proxy, "http://10.0.0.1/admin");
    const page = new FakePage("http://10.0.0.1/admin");
    await runInNetGuardScope(scope, async () => {
      followPage(page as never);
      await expect(throwIfGuardRefused(page as never)).rejects.toThrow("refused http://10.0.0.1 (a private network address)");
    });
  });

  describe("in a session with a list of sites", () => {
    const listed = async (page: FakePage, newTab: boolean, then: () => Promise<void>) => {
      const { scope } = await lasting();
      const sites = (scope.sites = new SiteScope(["shop.example"]));
      await runInNetGuardScope(scope, async () => {
        followPage(page as never, newTab);
        await then();
      });
      return sites;
    };
    const other = "http://other.example/x";

    it("is left as soon as it shows another site, and is not read", async () => {
      const page = new FakePage();
      const sites = await listed(page, false, async () => {
        page.opens(other);
        expect(page.went).toEqual(["about:blank"]);
        await expect(throwIfGuardRefused(page as never)).rejects.toThrow("The page went to http://other.example, which is not one of this session's sites, and was closed.");
        // The tab goes on from there.
        page.opens("http://shop.example/");
        await throwIfGuardRefused(page as never);
      });
      expect(page.went).toEqual(["about:blank"]);
      // The error has said it.
      expect(sites.takeUntold()).toEqual([]);
    });

    it("is closed when it is a new tab, also when it showed the other site before it was known", async () => {
      const before = new FakePage(other);
      const sites = await listed(before, true, async () => undefined);
      expect(before.closed).toBe(true);
      expect(sites.takeUntold()).toEqual([{ url: other, newTab: true, opened: true }]);

      const after = new FakePage("about:blank");
      await listed(after, true, async () => after.opens(other));
      expect(after.closed).toBe(true);

      // One that had a page of its own is a tab like the others by then.
      const used = new FakePage("http://shop.example/new");
      await listed(used, true, async () => used.opens(other));
      expect(used).toMatchObject({ closed: false, went: ["about:blank"] });
    });

    it("is left alone when nothing has opened in it, or a page of one of the sites", async () => {
      for (const url of ["", "about:blank", "http://shop.example/", "chrome-error://chromewebdata/"]) {
        const page = new FakePage(url);
        const sites = await listed(page, true, async () => throwIfGuardRefused(page as never));
        expect(page).toMatchObject({ closed: false, went: [] });
        expect(sites.takeUntold()).toEqual([]);
      }
    });
  });

  it("is left alone outside a guard scope", () => {
    const page = new FakePage();
    followPage(page as never);
    expect(page.eventNames()).toEqual([]);
  });
});
