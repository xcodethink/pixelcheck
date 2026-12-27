/**
 * What the page diagnostics (popups, network, cookies) say when a popup has
 * already closed, when a page makes far too much of something, and when
 * raw values are asked for.
 *
 * The browser is a small event emitter here: these cases are about what the
 * collector keeps and hides, and a real page cannot be made to produce them
 * on time.
 */
import { EventEmitter } from "node:events";
import type { BrowserContext, Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COOKIE_VALUE_REDACTED,
  NETWORK_REQUEST_CAP,
  POPUP_CAP,
  WhiteboxCollector,
  type WhiteboxCollectorOptions,
} from "../src/core/whitebox-collector.js";

afterEach(() => vi.unstubAllEnvs());

interface FakeCookie {
  name: string;
  value: string;
  domain: string;
}

class FakePopup {
  closed = false;
  asked: string[] = [];
  constructor(
    private readonly address: string,
    private readonly name: () => Promise<string> = async () => "Sign in",
  ) {}
  isClosed = (): boolean => this.closed;
  close = async (): Promise<void> => void (this.closed = true);
  waitForLoadState = async (): Promise<void> => undefined;
  url = (): string => this.address;
  title = (): Promise<string> => {
    this.asked.push("title");
    return this.name();
  };
  evaluate = async (): Promise<string> => {
    this.asked.push("text");
    return "Choose an account";
  };
}

function setUp(cookies: FakeCookie[] = [], opts: WhiteboxCollectorOptions = {}) {
  const context = Object.assign(new EventEmitter(), {
    cookies: async () =>
      cookies.map((c) => ({ ...c, path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" })),
  });
  const page = Object.assign(new EventEmitter(), { evaluate: async () => null });
  const collector = new WhiteboxCollector(context as unknown as BrowserContext, page as unknown as Page, opts);
  collector.attach();
  return { context, page, collector };
}

function request(url: string, failure?: string) {
  return {
    url: () => url,
    method: () => "GET",
    resourceType: () => "fetch",
    failure: () => (failure === undefined ? null : { errorText: failure }),
  };
}

function response(req: object, headers: Record<string, string>, more: object = {}) {
  return { request: () => req, status: () => 200, headers: () => headers, ...more };
}

describe("popups", () => {
  it("says which address a popup had when it closed itself before the page was read", async () => {
    const { context, collector } = setUp();
    const popup = new FakePopup("https://login.example/done?code=4%2FabcDEF&state=ok");
    context.emit("page", popup);
    await popup.close();

    const [seen] = (await collector.collect()).popups;
    expect(seen).toMatchObject({ closed: true, url: "" });
    expect(seen.last_seen_url).toMatch(/^https:\/\/login\.example\/done/);
    expect(JSON.stringify(seen)).not.toContain("abcDEF");
  });

  it("says nothing of the address of a popup that closed before it went anywhere", async () => {
    const { context, collector } = setUp();
    const popup = new FakePopup("about:blank");
    context.emit("page", popup);
    await popup.close();
    const [seen] = (await collector.collect()).popups;
    expect(seen.closed).toBe(true);
    expect(seen.last_seen_url).toBeUndefined();
  });

  it(`closes what a page opens past ${POPUP_CAP} popups and reports the first ones`, async () => {
    const { context, collector } = setUp();
    const popups = Array.from({ length: POPUP_CAP + 3 }, (_, i) => new FakePopup(`https://pop.example/${i}`));
    for (const popup of popups) context.emit("page", popup);

    const seen = (await collector.collect()).popups;
    expect(seen).toHaveLength(POPUP_CAP);
    expect(seen.map((p) => p.url)).toEqual(popups.slice(0, POPUP_CAP).map((p) => p.url()));
    expect(popups.map((p) => p.closed)).toEqual(popups.map((_, i) => i >= POPUP_CAP));
  });

  it("still reports a popup whose title cannot be read", async () => {
    const { context, collector } = setUp();
    context.emit("page", new FakePopup("https://pop.example/", async () => Promise.reject(new Error("navigating"))));
    const [seen] = (await collector.collect()).popups;
    expect(seen).toMatchObject({ url: "https://pop.example/", title: "", body_text: "Choose an account", closed: false });
  });
});

describe("the network log", () => {
  it(`keeps the first ${NETWORK_REQUEST_CAP} requests and counts the rest`, async () => {
    const { page, collector } = setUp();
    for (let i = 0; i < NETWORK_REQUEST_CAP + 7; i++) page.emit("request", request(`https://api.example/${i}`));
    const { network } = await collector.collect();
    expect(network.requests).toHaveLength(NETWORK_REQUEST_CAP);
    expect(network.request_count).toBe(NETWORK_REQUEST_CAP + 7);
    expect(network.truncated_count).toBe(7);
  });

  it("does not claim that it cut anything when it did not", async () => {
    const { page, collector } = setUp();
    page.emit("request", request("https://api.example/"));
    expect((await collector.collect()).network).not.toHaveProperty("truncated_count");
  });

  it("gives a size only when the server's length is a number", async () => {
    const { page, collector } = setUp();
    const answers: Array<[string, Record<string, string>]> = [
      ["https://api.example/known", { "content-length": "1234" }],
      ["https://api.example/none", {}],
      ["https://api.example/nonsense", { "content-length": "lots" }],
      ["https://api.example/negative", { "content-length": "-5" }],
    ];
    for (const [url, headers] of answers) {
      const req = request(url);
      page.emit("request", req);
      page.emit("response", response(req, headers));
    }
    const { requests } = (await collector.collect()).network;
    expect(requests.map((r) => r.size_bytes)).toEqual([1234, null, null, null]);
  });

  it("says that a service worker answered, when the browser does", async () => {
    const { page, collector } = setUp();
    for (const fromServiceWorker of [() => true, () => false, undefined]) {
      const req = request("https://api.example/");
      page.emit("request", req);
      page.emit("response", response(req, {}, { fromServiceWorker }));
    }
    const { requests } = (await collector.collect()).network;
    expect(requests.map((r) => r.from_cache)).toEqual([true, false, undefined]);
  });

  it("counts a failure of a request it never saw start, without inventing an entry", async () => {
    const { page, collector } = setUp();
    page.emit("requestfailed", request("https://api.example/early", "net::ERR_FAILED"));
    page.emit("response", response(request("https://api.example/early-too"), {}));
    const { network } = await collector.collect();
    expect(network).toMatchObject({ failure_count: 1, request_count: 0, failures: [], requests: [] });
  });

  it("says so when the browser gives no reason for a failure", async () => {
    const { page, collector } = setUp();
    const req = request("https://api.example/");
    page.emit("request", req);
    page.emit("requestfailed", req);
    expect((await collector.collect()).network.failures).toMatchObject([{ error_text: "unknown" }]);
  });
});

describe("cookies", () => {
  const cookies: FakeCookie[] = [
    { name: "theme", value: "dark blue", domain: "shop.example" },
    { name: "theme", value: "light green", domain: "pay.example" },
    { name: "session_id", value: "blue horse", domain: "shop.example" },
  ];

  it("never gives a value unless raw values were asked for", async () => {
    const { collector } = setUp(cookies);
    const seen = (await collector.collect()).cookies;
    expect(seen.map((c) => c.value)).toEqual(cookies.map(() => COOKIE_VALUE_REDACTED));
  });

  it("asked for raw values, gives each cookie its own value and still hides a session", async () => {
    vi.stubEnv("AUDIT_WHITEBOX_RAW_VALUES", "yes");
    const { collector } = setUp(cookies);
    const seen = (await collector.collect()).cookies;
    expect(seen.map((c) => [c.domain, c.value])).toEqual([
      ["shop.example", "dark blue"],
      ["pay.example", "light green"],
      ["shop.example", "[REDACTED]"],
    ]);
  });

  it("hides the names a caller adds", async () => {
    const { collector } = setUp(cookies, { rawValues: true, extraSensitiveKeyPatterns: ["THEME"] });
    const seen = (await collector.collect()).cookies;
    expect(JSON.stringify(seen)).not.toMatch(/dark blue|light green|blue horse/);
  });
});
