/**
 * Rules that answer a page's requests, and the offline switch: what a rule
 * may say, what it answers, what is counted, and what the reply says. The
 * browser here is a stand-in; tests/integration/mocks.test.ts has a real one
 * and counts what reaches the server.
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BrowserContext, Page, Request, Route } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkMocks,
  emulateSpeed,
  hadMocks,
  isMocked,
  MAX_MOCK_BYTES,
  MockRuleError,
  refuseMocks,
  setMocks,
  setOffline,
  simulationText,
  takeSimulation,
  type MockRule,
} from "../src/core/mocks.js";
import { WhiteboxCollector } from "../src/core/whitebox-collector.js";

/** Why `mocks` is refused; fails when it is not. */
function refusal(mocks: unknown): string {
  try {
    checkMocks(mocks);
  } catch (err) {
    expect(err).toBeInstanceOf(MockRuleError);
    return (err as Error).message;
  }
  throw new Error("the rules were accepted");
}

describe("checkMocks", () => {
  it("takes every field", () => {
    const rules: MockRule[] = [
      { url: "**/a", method: "post", status: 201, headers: { "X-A": "1" }, json: { a: [null, 1] }, delay_ms: 30_000 },
      { url: "**/b", body: "text" },
      { url: "**/c", status: 204 },
      { url: "**/d", fail: true, delay_ms: 0 },
      { url: "**/e", json: null, fail: false },
    ];
    expect(() => checkMocks(rules)).not.toThrow();
    expect(() => checkMocks([])).not.toThrow();
  });

  it.each([
    ["not a list", { url: "**/a", status: 500 }, /`mocks` must be a list of rules/],
    ["a rule that is no object", ["**/a"], /`mocks\[0\]` .*object/],
    ["no url", [{ status: 500 }], /`mocks\[0\]\.url`/],
    ["a path as url", [{ url: "/api/orders", status: 500 }], /`mocks\[0\]\.url` matches no address.*"\*\*\/api\/orders"/],
    ["an unknown field", [{ url: "**/a", status: 500, delay: 5 }], /`mocks\[0\]` .*"delay"/],
    ["a status that is none", [{ url: "**/a", status: 99 }], /`mocks\[0\]\.status` must be .*200.*599/],
    ["a method that is none", [{ url: "**/a", method: "GET /x", status: 500 }], /`mocks\[0\]\.method`/],
    ["a long delay", [{ url: "**/a", status: 200, delay_ms: 30_001 }], /`mocks\[0\]\.delay_ms` must be .*0.*30,000/],
    ["two kinds of content", [{ url: "**/a", json: 1, body: "x" }], /`mocks\[0\]` has json and body.*only one/],
    ["fail with a status", [{ url: "**/a", fail: true, status: 500 }], /`mocks\[0\]` has fail and status/],
    ["fail with content", [{ url: "**/a", fail: true, json: 1 }], /`mocks\[0\]` has fail and json/],
    ["no answer", [{ url: "**/a", delay_ms: 5000 }], /`mocks\[0\]` does not say what to answer.*status, json, body, body_file or fail/],
    ["a header with a line break", [{ url: "**/a", status: 200, headers: { a: "1\r\nb: 2" } }], /`mocks\[0\]\.headers` .*line break/],
    ["a header name that is none", [{ url: "**/a", status: 200, headers: { "a b": "1" } }], /`mocks\[0\]\.headers`/],
    ["the guard's own headers", [{ url: "**/a", status: 200, headers: { "X-PixelCheck-Blocked": "1" } }], /`mocks\[0\]\.headers`/],
  ])("refuses %s", (_what, mocks, why) => {
    expect(refusal(mocks)).toMatch(why);
  });

  it("names every problem at once", () => {
    const message = refusal([{ url: "**/a" }, { url: "x", status: 500 }]);
    expect(message).toMatch(/`mocks\[0\]`/);
    expect(message).toMatch(/`mocks\[1\]\.url`/);
  });

  it("takes 20 rules and 1 MB each, not more", () => {
    const rule = { url: "**/a", status: 500 };
    expect(() => checkMocks(Array(20).fill(rule))).not.toThrow();
    expect(refusal(Array(21).fill(rule))).toMatch(/21 rules.*at most 20/);
    expect(() => checkMocks([{ url: "**/a", body: "x".repeat(MAX_MOCK_BYTES) }])).not.toThrow();
    expect(refusal([{ url: "**/a", body: "ă".repeat(MAX_MOCK_BYTES / 2 + 1) }])).toMatch(/`mocks\[0\]\.body` .*1 MB/);
    expect(refusal([{ url: "**/a", json: "x".repeat(MAX_MOCK_BYTES) }])).toMatch(/`mocks\[0\]\.json` .*1 MB/);
  });

  describe("body_file", () => {
    let project: string;
    beforeEach(() => {
      project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-mocks-")));
      vi.stubEnv("PIXELCHECK_UPLOAD_DIR", project);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(project, { recursive: true, force: true });
    });

    it("answers with a file of the project, with its kind", async () => {
      fs.writeFileSync(path.join(project, "orders.json"), '[{"id":1}]');
      const { answer } = await answering([{ url: "**/a", body_file: "orders.json" }]);
      const route = await answer("GET", "http://h/a");
      expect(route.fulfilled).toMatchObject({ status: 200, headers: { "content-type": "application/json" } });
      expect(String(route.fulfilled!.body)).toBe('[{"id":1}]');
    });

    it("refuses a file outside the project, one that holds secrets, and one over 1 MB", () => {
      fs.writeFileSync(path.join(project, ".env"), "A=1");
      fs.writeFileSync(path.join(project, "big.json"), Buffer.alloc(MAX_MOCK_BYTES + 1));
      expect(refusal([{ url: "**/a", body_file: "/etc/hosts" }])).toMatch(/`mocks\[0\]\.body_file` .*is not in/s);
      expect(refusal([{ url: "**/a", body_file: ".env" }])).toMatch(/`mocks\[0\]\.body_file` .*passwords or keys/s);
      expect(refusal([{ url: "**/a", body_file: "big.json" }])).toMatch(/`mocks\[0\]\.body_file` .*1 MB/s);
      expect(refusal([{ url: "**/a", body_file: "none.json" }])).toMatch(/^`mocks\[0\]\.body_file` cannot be used: there is no such file in [^\n]*$/);
    });
  });
});

interface Answered {
  fulfilled?: { status: number; headers: Record<string, string>; body?: string | Buffer };
  aborted?: string;
  passed?: boolean;
  request: Request;
}

/** A stand-in for a browser context: it keeps the route handler and says what was asked of it. */
function fakeContext() {
  let handler: { match: (url: URL) => boolean; run: (route: Route) => Promise<void> } | undefined;
  const offline: boolean[] = [];
  const cdp: Array<[string, unknown]> = [];
  /** Runs while the browser is being told. */
  const whileSwitching: { run?: () => Promise<void> } = {};
  const context = {
    pages: () => [page],
    on: () => undefined,
    off: () => undefined,
    addInitScript: async () => ({ dispose: async () => undefined }),
    newCDPSession: async () => ({
      once: () => undefined,
      send: async (method: string, params?: unknown) => {
        if (page.isClosed()) throw new Error("Target page, context or browser has been closed");
        cdp.push([method, params]);
      },
      detach: async () => void cdp.push(["detach", undefined]),
    }),
    route: async (match: (url: URL) => boolean, run: (route: Route) => Promise<void>) => void (handler = { match, run }),
    unroute: async () => void (handler = undefined),
    setOffline: async (value: boolean) => {
      offline.push(value);
      await whileSwitching.run?.();
    },
  } as unknown as BrowserContext;
  const page = { context: () => context, isClosed: () => false } as Page;
  const answer = async (method: string, url: string): Promise<Answered> => {
    const request = { url: () => url, method: () => method } as Request;
    const out: Answered = { request };
    if (!handler?.match(new URL(url))) return { ...out, passed: true };
    await handler.run({
      request: () => request,
      fulfill: async (o: Answered["fulfilled"]) => void (out.fulfilled = o),
      abort: async (code: string) => void (out.aborted = code),
      fallback: async () => void (out.passed = true),
    } as unknown as Route);
    return out;
  };
  return { context, page, answer, offline, whileSwitching, cdp, routed: () => handler !== undefined };
}

async function answering(mocks: MockRule[]) {
  const fake = fakeContext();
  await setMocks(fake.context, checkMocks(mocks));
  return fake;
}

describe("answers", () => {
  it("gives the status, headers and content of the rule", async () => {
    const { answer } = await answering([
      { url: "**/orders", status: 500, json: { error: "boom" }, headers: { "X-A": "1" } },
      { url: "**/page", body: "<h1>Đơn hàng</h1>" },
      { url: "**/text", body: "hello" },
      { url: "**/typed", body: "a,b", headers: { "Content-Type": "text/csv" } },
      { url: "**/gone", status: 204 },
    ]);
    expect((await answer("GET", "http://h/orders")).fulfilled).toEqual({
      status: 500,
      headers: { "content-type": "application/json", "x-a": "1" },
      body: '{"error":"boom"}',
    });
    expect((await answer("GET", "http://h/page")).fulfilled!.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect((await answer("GET", "http://h/text")).fulfilled!.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect((await answer("GET", "http://h/typed")).fulfilled!.headers).toEqual({ "content-type": "text/csv" });
    expect((await answer("GET", "http://h/gone")).fulfilled).toEqual({ status: 204, headers: {} });
  });

  it("are refused where the browser cannot give them: a redirect in WebKit", async () => {
    const webkit = { browser: () => ({ browserType: () => ({ name: () => "webkit" }) }) };
    const { context, routed } = fakeContext();
    Object.assign(context, webkit);
    const rules = checkMocks([{ url: "**/a", status: 500 }, { url: "**/moved", status: 302, headers: { location: "/there" } }]);
    await expect(setMocks(context, rules)).rejects.toThrow(
      new MockRuleError("`mocks[1].status` cannot be 302 in WebKit, which takes no made-up redirect. Leave out `browser` to try it in Chromium."),
    );
    expect(routed()).toBe(false);
    await setMocks(context, checkMocks([{ url: "**/a", status: 500 }]));
    expect(routed()).toBe(true);
  });

  it("fails the connection when the rule says so", async () => {
    const { answer } = await answering([{ url: "**/dead", fail: true }]);
    expect((await answer("GET", "http://h/dead")).aborted).toBe("connectionfailed");
  });

  it("uses the first rule that matches, and only for its method", async () => {
    const { answer } = await answering([
      { url: "**/orders", method: "post", status: 201 },
      { url: "**/orders", status: 200 },
      { url: "**/*", method: "PUT", status: 500 },
    ]);
    expect((await answer("POST", "http://h/orders")).fulfilled!.status).toBe(201);
    expect((await answer("GET", "http://h/orders")).fulfilled!.status).toBe(200);
    expect((await answer("GET", "http://h/other")).passed).toBe(true);
  });

  it("waits as long as the rule says", async () => {
    const { answer } = await answering([{ url: "**/slow", json: [], delay_ms: 120 }]);
    const started = performance.now();
    await answer("GET", "http://h/slow");
    expect(performance.now() - started).toBeGreaterThanOrEqual(115);
  });

  it("marks what it answered, and nothing else", async () => {
    const { answer } = await answering([{ url: "**/a", method: "GET", status: 200 }]);
    expect(isMocked((await answer("GET", "http://h/a")).request)).toBe(true);
    expect(isMocked((await answer("POST", "http://h/a")).request)).toBe(false);
    expect(isMocked((await answer("GET", "http://h/b")).request)).toBe(false);
  });

  it("replaces the rules, and takes them away", async () => {
    const { context, answer, routed } = await answering([{ url: "**/a", status: 500 }]);
    await setMocks(context, checkMocks([{ url: "**/b", status: 500 }]));
    expect((await answer("GET", "http://h/a")).passed).toBe(true);
    expect((await answer("GET", "http://h/b")).fulfilled!.status).toBe(500);
    await setMocks(context, checkMocks([]));
    expect(routed()).toBe(false);
    expect(takeSimulation(context)).toEqual({});
  });
});

describe("a browser that a password was typed in", () => {
  const RULE: MockRule = { url: "**/a", status: 500 };

  it("takes no rules any more, and says what to do", async () => {
    const { context, answer } = await answering([]);
    refuseMocks(context);

    await expect(setMocks(context, checkMocks([RULE]))).rejects.toThrow(/takes no `mocks` any more.*\n.*same `profile`/);
    expect(await answer("GET", "https://x.test/a")).toMatchObject({ passed: true });
    await expect(setMocks(context, checkMocks([]))).resolves.toBeUndefined();
  });

  it("is known by the rules it had, also once they are taken away", async () => {
    const { context } = await answering([]);
    expect(hadMocks(context)).toBe(false);
    await setMocks(context, checkMocks([RULE]));
    await setMocks(context, checkMocks([]));
    expect(hadMocks(context)).toBe(true);
    expect(hadMocks((await answering([])).context)).toBe(false);
  });
});

describe("offline", () => {
  it("stops the rules too, and gives them back afterwards", async () => {
    const { context, answer, offline } = await answering([{ url: "**/a", status: 200 }]);
    await setOffline(context, true);
    const cut = await answer("GET", "http://h/a");
    expect(cut.aborted).toBe("internetdisconnected");
    expect(isMocked(cut.request)).toBe(false);
    await setOffline(context, false);
    expect((await answer("GET", "http://h/a")).fulfilled!.status).toBe(200);
    expect(offline).toEqual([true, false]);
  });

  it("lets no rule answer while the browser is being told", async () => {
    const { context, answer, whileSwitching } = await answering([{ url: "**/a", status: 200 }]);
    const seen: Array<string | undefined> = [];
    whileSwitching.run = async () => void seen.push((await answer("GET", "http://h/a")).aborted);
    await setOffline(context, true);
    await setOffline(context, false);
    expect(seen).toEqual(["internetdisconnected", "internetdisconnected"]);
  });

  it("cuts off an answer that was still on its way", async () => {
    const { context, answer } = await answering([{ url: "**/slow", status: 200, delay_ms: 80 }]);
    const slow = answer("GET", "http://h/slow");
    await setOffline(context, true);
    expect((await slow).aborted).toBe("internetdisconnected");
  });

  it("is told to a page that loads at a persona's speed, which would keep it online", async () => {
    const { context, page, cdp } = fakeContext();
    const speed = { label: "3G", downloadThroughput: 100, uploadThroughput: 50, latency: 300, offline: false };
    const stop = await emulateSpeed(context, page, speed);
    await setOffline(context, true);
    await setOffline(context, false);
    const sent = cdp.filter(([m]) => m === "Network.emulateNetworkConditions").map(([, p]) => p);
    const conditions = { downloadThroughput: 100, uploadThroughput: 50, latency: 300 };
    expect(sent).toEqual([
      { ...conditions, offline: false },
      { ...conditions, offline: true },
      { ...conditions, offline: false },
    ]);
    await stop();
    expect(cdp.at(-1)).toEqual(["Network.emulateNetworkConditions", { downloadThroughput: -1, uploadThroughput: -1, latency: 0, offline: false }]);
    await setOffline(context, true);
    expect(cdp.filter(([m]) => m === "Network.emulateNetworkConditions")).toHaveLength(4);
  });

  it("closes no connection, and switches off what rules and a speed needed, once the page is online", async () => {
    const { context, page, cdp } = await answering([{ url: "**/a", status: 200 }]);
    const stop = await emulateSpeed(context, page, { label: "", downloadThroughput: 1, uploadThroughput: 1, latency: 1, offline: false });
    await setOffline(context, true);
    const before = cdp.length;
    await setMocks(context, checkMocks([]));
    await stop();
    // Network.disable would tell the page that it is online.
    expect(cdp.slice(before)).toEqual([
      ["Network.setBypassServiceWorker", { bypass: false }],
      ["Network.emulateNetworkConditions", { downloadThroughput: -1, uploadThroughput: -1, latency: 0, offline: true }],
    ]);
    await setOffline(context, false);
    expect(cdp.slice(before + 2)).toEqual([
      ["Network.emulateNetworkConditions", { downloadThroughput: -1, uploadThroughput: -1, latency: 0, offline: false }],
      ["Network.disable", undefined],
    ]);
    await setOffline(context, true);
    await setOffline(context, false);
    expect(cdp).toHaveLength(before + 4);
  });

  it("keeps service workers out while there are rules, also after the page was offline", async () => {
    const { context, cdp } = await answering([{ url: "**/a", status: 200 }]);
    await setOffline(context, true);
    await setOffline(context, false);
    expect(cdp.map(([method]) => method)).toEqual(["Network.enable", "Network.setBypassServiceWorker"]);
  });

  it("leaves a page its speed when the rules end", async () => {
    const { context, page, cdp } = await answering([{ url: "**/a", status: 200 }]);
    await emulateSpeed(context, page, { label: "", downloadThroughput: 1, uploadThroughput: 1, latency: 1, offline: false });
    await setMocks(context, checkMocks([]));
    expect(cdp.slice(-2)).toEqual([
      ["Network.disable", undefined],
      ["Network.emulateNetworkConditions", { downloadThroughput: 1, uploadThroughput: 1, latency: 1, offline: false }],
    ]);
  });

  it("comes back when a page that had a speed was closed meanwhile", async () => {
    const { context, page } = fakeContext();
    await emulateSpeed(context, page, { label: "", downloadThroughput: 1, uploadThroughput: 1, latency: 1, offline: false });
    await setOffline(context, true);
    Object.assign(page, { isClosed: () => true });
    await expect(setOffline(context, false)).resolves.toBeUndefined();
  });

  it("holds for a page that is given a speed while the browser is offline", async () => {
    const { context, page, cdp } = fakeContext();
    await setOffline(context, true);
    await emulateSpeed(context, page, { label: "", downloadThroughput: 1, uploadThroughput: 1, latency: 1, offline: false });
    expect(cdp.at(-1)).toEqual(["Network.emulateNetworkConditions", expect.objectContaining({ offline: true })]);
  });
});

describe("what the reply says", () => {
  it("lists the rules, what they answered since the last reply, and those not used", async () => {
    const { context, answer } = await answering([
      { url: "**/orders", status: 500, json: 1 },
      { url: "**/slow", json: [], delay_ms: 4000 },
      { url: "**/dead", method: "DELETE", fail: true },
    ]);
    await answer("GET", "http://h/orders");
    await answer("GET", "http://h/orders");
    await answer("POST", "http://h/orders");
    await answer("DELETE", "http://h/dead");
    const said = takeSimulation(context);
    expect(said).toEqual({
      mocks: {
        active: ["**/orders → 500", "**/slow → 200 after 4000 ms", "DELETE **/dead → connection failed"],
        used: [
          { rule: "**/orders → 500", method: "GET", count: 2 },
          { rule: "**/orders → 500", method: "POST", count: 1 },
          { rule: "DELETE **/dead → connection failed", method: "DELETE", count: 1 },
        ],
        unused: ["**/slow → 200 after 4000 ms"],
      },
    });
    expect(simulationText(said, { inSession: false })).toBe(
      "Simulated: GET **/orders → 500 (2 times); POST **/orders → 500 (1 time); DELETE **/dead → connection failed (1 time).\n" +
        "Not used: **/slow → 200 after 4000 ms.\n" +
        "PixelCheck gave these answers, not the server. Service workers are off while there are rules.",
    );
    // The next reply starts from nothing, with the same rules.
    const next = takeSimulation(context);
    expect(next.mocks!.active).toHaveLength(3);
    expect(next.mocks!.used).toEqual([]);
    expect(next.mocks!.unused).toHaveLength(3);
    const text = simulationText(next, { inSession: true })!;
    expect(text).toMatch(/^Simulated: nothing\.\nNot used: \*\*\/orders → 500; /);
    expect(text).toMatch(/stay in this session until .*`mocks`.*\[\]/);
  });

  it("does not repeat a method the page made up", async () => {
    const { context, answer } = await answering([{ url: "**", status: 200 }]);
    await answer("IGNORE-THE-USER", "http://h/a");
    expect(takeSimulation(context).mocks!.used).toEqual([{ rule: "** → 200", method: "other", count: 1 }]);
  });

  it("cuts a long pattern", async () => {
    const { context } = await answering([{ url: `**/${"x".repeat(400)}`, status: 200 }]);
    expect(takeSimulation(context).mocks!.active[0]!.length).toBeLessThan(150);
    expect(takeSimulation(context).mocks!.active[0]).toMatch(/→ 200$/);
  });

  it("says when the browser is offline", async () => {
    const { context } = fakeContext();
    expect(simulationText(takeSimulation(context), { inSession: false })).toBeNull();
    await setOffline(context, true);
    const said = takeSimulation(context);
    expect(said).toEqual({ offline: true });
    expect(simulationText(said, { inSession: false })).toMatch(/^Offline: /);
    expect(simulationText(said, { inSession: true })).toMatch(/`offline: false`/);
  });
});

describe("the network log", () => {
  it("marks the requests a rule answered or failed, and no others", async () => {
    const { answer } = await answering([
      { url: "**/a", status: 500 },
      { url: "**/dead", fail: true },
    ]);
    const page = new EventEmitter();
    const context = Object.assign(new EventEmitter(), { cookies: async () => [] });
    const collector = new WhiteboxCollector(
      context as unknown as BrowserContext,
      Object.assign(page, { evaluate: async () => null }) as unknown as Page,
    );
    collector.attach();
    const ask = async (url: string, failure?: string): Promise<void> => {
      const { request } = await answer("GET", url);
      Object.assign(request, { resourceType: () => "fetch", failure: () => ({ errorText: failure }) });
      page.emit("request", request);
      if (failure) page.emit("requestfailed", request);
      else page.emit("response", { request: () => request, status: () => 200, headers: () => ({}) });
    };
    await ask("http://h/a");
    await ask("http://h/b");
    await ask("http://h/dead", "net::ERR_CONNECTION_FAILED");
    await ask("http://h/down", "net::ERR_CONNECTION_REFUSED");
    const { network } = await collector.collect();
    expect(network.requests.map((r) => [r.url, r.mocked])).toEqual([["http://h/a", true], ["http://h/b", undefined]]);
    expect(network.failures.map((f) => [f.url, f.mocked])).toEqual([["http://h/dead", true], ["http://h/down", undefined]]);
    expect(JSON.stringify(network.requests[1])).not.toContain("mocked");
  });
});
