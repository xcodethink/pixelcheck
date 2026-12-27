/**
 * What a navigation that did not open is blamed on, in the cases between:
 * a hop over http before a refused https one, a flood of redirects, a
 * browser that gives no reason, a person who used the page in the meantime,
 * and the last step of a redirect that the proxy could not carry.
 */
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";

import {
  followPage,
  gotoChecked,
  GuardRefusedPageError,
  isGuardStop,
  NoAnswerError,
  passOverRefusedSite,
  placeOf,
  throwIfGuardRefused,
  UnresolvedHostError,
  untoldRefusals,
  UpstreamProxyError,
} from "../src/core/net-guard/navigation.js";
import { addGuardRecord } from "../src/core/net-guard/records.js";
import { newNetGuardScope, runInNetGuardScope, type NetGuardScope } from "../src/core/net-guard/scope.js";
import { SiteScope } from "../src/core/session/site-scope.js";

const newScope = (): NetGuardScope => newNetGuardScope({ allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } });
const VIA = "http://127.0.0.1:7890";

interface Hop {
  redirected?: boolean;
  headers?: Record<string, string>;
  /** The browser's reason, or null when it gives none. */
  failed?: string | null;
  /** What the guard records once the request has reached it. */
  records?: () => void;
}

/** The parts of a Playwright page the navigation watch uses. */
class FakePage extends EventEmitter {
  frame = { url: () => this.at };
  at = "about:blank";
  /** What happens while the browser opens an address. */
  opening: (url: string) => void = () => {};
  constructor(private readonly browser = "chromium") {
    super();
  }
  mainFrame = () => this.frame;
  url = () => this.at;
  close = async () => {};
  context = () => ({ browser: () => ({ browserType: () => ({ name: () => this.browser }) }) });
  async goto(url: string): Promise<null> {
    this.at = url;
    try {
      if (url !== "about:blank") this.opening(url);
    } catch (err) {
      // The browser shows its error page a moment later, after a frame of the old page has moved.
      setTimeout(() => {
        this.emit("framenavigated", {});
        this.emit("framenavigated", this.frame);
      }, 5);
      throw err;
    }
    return null;
  }
  hop(url: string, { redirected = false, headers, failed, records }: Hop = {}): void {
    const request = {
      isNavigationRequest: () => true,
      frame: () => this.frame,
      url: () => url,
      redirectedFrom: () => (redirected ? {} : null),
      failure: () => (failed ? { errorText: failed } : null),
    };
    this.emit("request", request);
    records?.();
    if (headers) this.emit("response", { url: () => url, headers: () => headers, request: () => request });
    if (failed !== undefined) this.emit("requestfailed", request);
  }
}

async function failure(work: Promise<unknown>): Promise<Error> {
  const err = await work.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(Error);
  return err as Error;
}

const open = (scope: NetGuardScope, page: FakePage, url: string): Promise<unknown> => runInNetGuardScope(scope, () => gotoChecked(page as never, url));

describe("the proxy this machine uses", () => {
  it("is named, with the place the page redirected to, when it could not carry that one", async () => {
    const scope = newScope();
    const page = new FakePage();
    page.opening = () => {
      scope.failed.push({ target: "http://b.test/sign-in", via: VIA, from: "environment", reason: "did not answer" });
      page.hop("http://a.test/");
      page.hop("http://b.test/sign-in?next=1", { redirected: true, headers: { "x-pixelcheck-failed": "upstream" } });
    };
    const err = await failure(open(scope, page, "http://a.test/"));
    expect(err).toBeInstanceOf(UpstreamProxyError);
    expect(err.message).toContain(`Could not open http://a.test/: the proxy ${VIA} did not answer.`);
    expect(err.message).toMatch(/The page redirected to http:\/\/b\.test\.$/);
  });

  it("is named without a place when it was the address itself, and with it when the page went there later", async () => {
    const scope = newScope();
    const page = new FakePage();
    page.opening = (url) => {
      scope.failed.push({ target: "a.test:443", via: VIA, from: "environment", reason: "did not answer" });
      page.hop(url, { failed: "net::ERR_TUNNEL_CONNECTION_FAILED" });
    };
    const itself = await failure(open(scope, page, "https://a.test/"));
    expect(itself.message).not.toContain("The page");

    page.opening = (url) => page.hop(url, { headers: {} });
    await open(scope, page, "http://shop.test/");
    scope.failed.push({ target: "pay.test:443", via: VIA, from: "environment", reason: "did not answer" });
    page.hop("https://pay.test/", { failed: "net::ERR_TUNNEL_CONNECTION_FAILED" });
    const later = await failure(throwIfGuardRefused(page as never));
    expect(later.message).toContain("The page sent the browser to pay.test:443. The browser reported net::ERR_TUNNEL_CONNECTION_FAILED.");
  });
});

describe("a refused step on the way", () => {
  const refuses = (scope: NetGuardScope, page: FakePage, hops: string[]): void => {
    page.opening = () => {
      for (const [i, url] of hops.entries()) page.hop(url, { redirected: i > 0 });
      scope.blocked.push({ target: "10.0.0.1:443", cls: "private" });
      throw new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://10.0.0.1/");
    };
  };

  it("is found behind a plain http one", async () => {
    const scope = newScope();
    const page = new FakePage();
    refuses(scope, page, ["http://a.test/", "https://10.0.0.1/"]);
    const err = await failure(open(scope, page, "http://a.test/"));
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect(err.message).toContain("refused 10.0.0.1:443 (a private network address)");
  });

  it("is not this navigation's once the browser has followed as many redirects as it does", async () => {
    const scope = newScope();
    const page = new FakePage();
    refuses(scope, page, [...Array.from({ length: 21 }, (_, i) => `https://a.test/${i}`), "https://10.0.0.1/"]);
    const err = await failure(open(scope, page, "https://a.test/0"));
    expect(isGuardStop(err)).toBe(false);
    expect(err.message).toContain("net::ERR_TUNNEL_CONNECTION_FAILED");
  });

  it("is told apart from the site's own failure when the browser gives no reason", async () => {
    const run = async (browser: string): Promise<unknown> => {
      const scope = newScope();
      const page = new FakePage(browser);
      page.opening = (url) => page.hop(url, { headers: {} });
      await open(scope, page, "http://shop.test/");
      scope.blocked.push({ target: "10.0.0.1:443", cls: "private" });
      page.hop("https://10.0.0.1/", { failed: null });
      return throwIfGuardRefused(page as never).then(() => "read on", (e: Error) => e.name);
    };
    // WebKit has a reason of its own for each failure, so the record decides there.
    expect(await run("webkit")).toBe("GuardRefusedPageError");
    expect(await run("chromium")).toBe("read on");
  });

  it("counts by the guard's header alone only for a class of address there is", async () => {
    const run = async (cls: string): Promise<unknown> => {
      const scope = newScope();
      const page = new FakePage();
      page.opening = (url) => {
        // So many others that the record of this one is gone.
        for (let i = 0; i < 1_200; i++) addGuardRecord(scope.blocked, { target: `http://10.0.0.2/${i}`, cls: "private" });
        page.hop(url, { headers: { "x-pixelcheck-blocked": cls } });
      };
      return open(scope, page, "http://10.0.0.1/").then(() => "read on", (e: Error) => e.name);
    };
    expect(await run("private")).toBe("GuardRefusedPageError");
    expect(await run("toString")).toBe("read on");
  });
});

describe("a site that is not there", () => {
  it("is named where a redirect led to it, and alone where it was asked for", async () => {
    const to = async (from: string, header: Record<string, string>): Promise<Error> => {
      const page = new FakePage();
      page.opening = () => page.hop("http://gone.test:81/x", { redirected: true, headers: header });
      return failure(open(newScope(), page, from));
    };
    const unresolved = await to("http://a.test/", { "x-pixelcheck-unresolved": "1" });
    expect(unresolved).toBeInstanceOf(UnresolvedHostError);
    expect(unresolved.message).toMatch(/gone\.test did not resolve.*\nDetail: The page redirected to gone\.test:81\.$/s);
    const silent = await to("http://gone.test:81/x", { "x-pixelcheck-no-answer": "did not answer" });
    expect(silent).toBeInstanceOf(NoAnswerError);
    expect(silent.message).toContain("gone.test:81 did not answer, so there is no page to read.");
    expect(silent.message).not.toContain("Detail:");
  });

  it("is not taken from the headers of a page over https, which its site writes", async () => {
    const page = new FakePage();
    page.opening = (url) => page.hop(url, { headers: { "x-pixelcheck-unresolved": "1", "x-pixelcheck-blocked": "private" } });
    await open(newScope(), page, "https://a.test/");
    await throwIfGuardRefused(page as never);
  });
});

describe("between two calls", () => {
  it("an address a person tried and left again does not fail the next call", async () => {
    const scope = newScope();
    const page = new FakePage();
    page.at = "http://shop.test/";
    await runInNetGuardScope(scope, async () => followPage(page as never));
    const refuse = (): void =>
      page.hop("http://10.0.0.1/", {
        headers: { "x-pixelcheck-blocked": "private" },
        records: () => scope.blocked.push({ target: "http://10.0.0.1/", cls: "private" }),
      });
    scope.withPerson = true;
    refuse();
    page.hop("http://shop.test/cart", { headers: {} });
    await throwIfGuardRefused(page as never);

    refuse();
    expect(await failure(throwIfGuardRefused(page as never))).toBeInstanceOf(GuardRefusedPageError);
  });

  it("a site the page tried to go to is told once and does not fail the next call", async () => {
    const scope = newScope();
    const sites = (scope.sites = new SiteScope(["shop.test"]));
    const page = new FakePage();
    page.at = "http://shop.test/";
    await runInNetGuardScope(scope, async () => followPage(page as never));
    await passOverRefusedSite(page as never);
    sites.refuse({ url: "https://other.test/a", newTab: false });
    page.hop("https://other.test/a");
    await passOverRefusedSite(page as never);
    await throwIfGuardRefused(page as never);
    expect(untoldRefusals(scope.sites)[0]).toContain("tried to go to");
    expect(untoldRefusals(scope.sites)).toEqual([]);
    expect(untoldRefusals(undefined)).toEqual([]);

    page.hop("https://other.test/b");
    expect((await failure(throwIfGuardRefused(page as never))).message).toContain("The page tried to go to https://other.test,");
  });
});

describe("a refused place in a message", () => {
  it("keeps its scheme and port, and only its host is cut", () => {
    expect(placeOf("https://a.test:8443/secret?x=1")).toBe("https://a.test:8443");
    expect(placeOf(`${"h".repeat(90)}:443`)).toBe(`${"h".repeat(55)}…:443`);
    expect(placeOf("no-port-here")).toBe("no-port-here");
    expect(placeOf(`http://bad host/${"p".repeat(90)}`)).toHaveLength(60);
  });
});
