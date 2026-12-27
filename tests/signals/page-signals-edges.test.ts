/**
 * What the goal-driven audit concludes from the page's requests and errors:
 * a criterion about a request must not count as met by a request that never
 * got an answer, and a request the page did not make must not be counted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Page } from "playwright";
import { ErrorSignalCollector } from "../../src/agent/signals/errors.js";
import { NetworkSignalCollector } from "../../src/agent/signals/network.js";
import { checkNetworkCriterion } from "../../src/agent/convergence.js";
import type { SuccessCriterion } from "../../src/core/types.js";

const request = (url: string, opts: { method?: string; type?: string; failure?: string | null } = {}) => ({
  url: () => url,
  method: () => opts.method ?? "GET",
  resourceType: () => opts.type ?? "fetch",
  failure: () => (opts.failure ? { errorText: opts.failure } : null),
});
const response = (req: ReturnType<typeof request>, status: number) => ({
  request: () => req,
  status: () => status,
  url: () => req.url(),
});
const criterion = (expected: Record<string, unknown>): SuccessCriterion =>
  ({ id: "saved", description: "the order is saved", verification: "network", expected }) as SuccessCriterion;

let page: EventEmitter;
beforeEach(() => {
  page = new EventEmitter();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a criterion about a request", () => {
  let network: NetworkSignalCollector;
  beforeEach(() => {
    network = new NetworkSignalCollector(page as unknown as Page);
    network.start();
  });

  it("with a status is not met by a request that failed without an answer", () => {
    const req = request("https://shop.example/api/orders", { method: "POST", failure: "net::ERR_CONNECTION_REFUSED" });
    page.emit("request", req);
    page.emit("requestfailed", req);
    expect(checkNetworkCriterion(criterion({ url_pattern: "/api/orders", status_range: [200, 299] }), network)).toBe(false);
  });

  it("with a status is not met by a request that is still waiting for its answer, and is met once it came", () => {
    const req = request("https://shop.example/api/orders", { method: "POST" });
    page.emit("request", req);
    const saved = criterion({ url_pattern: "/api/orders", status_range: [200, 299] });
    expect(checkNetworkCriterion(saved, network)).toBe(false);
    page.emit("response", response(req, 201));
    expect(checkNetworkCriterion(saved, network)).toBe(true);
  });

  it("with a time limit is not met while the request runs, nor by one that took longer", () => {
    vi.useFakeTimers();
    const req = request("https://shop.example/api/search");
    page.emit("request", req);
    const quick = criterion({ url_pattern: "/api/search", max_duration_ms: 500 });
    expect(checkNetworkCriterion(quick, network)).toBe(false);
    vi.advanceTimersByTime(800);
    page.emit("response", response(req, 200));
    expect(checkNetworkCriterion(quick, network)).toBe(false);
    expect(checkNetworkCriterion(criterion({ url_pattern: "/api/search", max_duration_ms: 1000 }), network)).toBe(true);
  });

  it("without a status asks only that the page sent the request", () => {
    page.emit("request", request("https://shop.example/api/track"));
    expect(checkNetworkCriterion(criterion({ url_pattern: "/api/track" }), network)).toBe(true);
    expect(checkNetworkCriterion(criterion({ url_pattern: "/api/other" }), network)).toBe(false);
  });

  it("ignores an answer to a request that was sent before the listening began", () => {
    const early = request("https://shop.example/api/early");
    page.emit("response", response(early, 200));
    page.emit("requestfailed", request("https://shop.example/api/early2"));
    expect(network.snapshot()).toMatchObject({ total_requests: 0, failed_requests: 0 });
  });

  it("counts a request once after start was called twice", () => {
    network.start();
    const req = request("https://shop.example/a", { failure: "net::ERR_FAILED" });
    page.emit("request", req);
    page.emit("requestfailed", req);
    expect(network.snapshot()).toMatchObject({ total_requests: 1, failed_requests: 1, status_counts: { err: 1 } });
    network.stop();
    expect(page.listenerCount("request") + page.listenerCount("response") + page.listenerCount("requestfailed")).toBe(0);
  });

  it("says a failure without a reason is of unknown cause", () => {
    const req = request("https://shop.example/a");
    page.emit("request", req);
    page.emit("requestfailed", req);
    expect(network.snapshot().failures[0]).toMatchObject({ failed: true, failure_reason: "unknown", status: null });
  });
});

describe("the page's errors", () => {
  let errors: ErrorSignalCollector;
  beforeEach(() => {
    errors = new ErrorSignalCollector(page as unknown as Page);
    errors.start();
  });

  it("are counted once after start was called twice", () => {
    errors.start();
    page.emit("pageerror", new Error("boom"));
    expect(errors.snapshot().pageerrors).toBe(1);
  });

  it("leave out what a pattern allows, whatever kind of error it is", () => {
    errors.setIgnorePatterns(["analytics\\.example"]);
    page.emit("pageerror", new Error("analytics.example is not defined"));
    page.emit("requestfailed", request("https://analytics.example/collect", { failure: "net::ERR_BLOCKED_BY_CLIENT" }));
    page.emit("response", response(request("https://analytics.example/a.js", { type: "script" }), 404));
    expect(errors.snapshot().total).toBe(0);
    page.emit("requestfailed", request("https://shop.example/cart"));
    expect(errors.snapshot().records.map((r) => r.message)).toEqual(["GET https://shop.example/cart — failed"]);
  });

  it("do not include a resource that loaded", () => {
    page.emit("response", response(request("https://shop.example/a.js", { type: "script" }), 200));
    page.emit("response", response(request("https://shop.example/b.css", { type: "stylesheet" }), 399));
    expect(errors.snapshot().total).toBe(0);
  });

  it("name an error that has no message by what it is", () => {
    page.emit("pageerror", Object.assign(new RangeError(""), { stack: undefined }));
    const [record] = errors.snapshot().records;
    expect(record!.message).toBe("RangeError");
    expect(record!.location).toBeUndefined();
  });
});
