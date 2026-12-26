/**
 * What a call listens to on a page is taken off again when the call ends,
 * for a browser that stays open: otherwise every call adds another set.
 */
import { EventEmitter } from "node:events";

import { describe, expect, it, vi } from "vitest";
import type { BrowserContext, Page } from "playwright";

import { PerformanceSignalCollector } from "../src/agent/signals/performance.js";
import { listenForConsoleErrors } from "../src/core/console-errors.js";
import { PROXY_CHALLENGE } from "../src/core/net-guard/challenge.js";
import type { ConsoleError } from "../src/core/types.js";
import { WhiteboxCollector } from "../src/core/whitebox-collector.js";

/** How many listeners `target` has, over all events. */
function listeners(target: EventEmitter): number {
  return target.eventNames().reduce((n, event) => n + target.listenerCount(event), 0);
}

it("the white-box collector leaves out the request that only fetched the network guard's question for a login", async () => {
  const context = Object.assign(new EventEmitter(), { cookies: async () => [], pages: () => [] });
  const page = Object.assign(new EventEmitter(), { evaluate: async () => ({}), url: () => "https://shop.example/", isClosed: () => false });
  const collector = new WhiteboxCollector(context as unknown as BrowserContext, page as unknown as Page);
  collector.attach();
  const answered = (status: number, headers: Record<string, string>): void => {
    const request = { url: () => "http://shop.example/", method: () => "GET", resourceType: () => "document", failure: () => null };
    page.emit("request", request);
    page.emit("response", { request: () => request, status: () => status, headers: () => headers });
  };
  answered(407, { "proxy-authenticate": PROXY_CHALLENGE });
  answered(200, {});
  const { network } = await collector.collect();
  expect(network).toMatchObject({ request_count: 1, requests: [{ status: 200 }] });
});

describe("listeners of a call", () => {
  it("the white-box collector takes its own off the page and the context, and leaves others", () => {
    const context = new EventEmitter();
    const page = new EventEmitter();
    page.on("request", () => undefined);
    const collector = new WhiteboxCollector(context as unknown as BrowserContext, page as unknown as Page);

    collector.attach();
    collector.attach();
    expect(listeners(context)).toBe(1);
    expect(listeners(page)).toBe(4);

    collector.detach();
    expect(listeners(context)).toBe(0);
    expect(listeners(page)).toBe(1);

    collector.detach();
    collector.attach();
    expect(listeners(page)).toBe(4);
  });

  it("the white-box collector keeps what it gathered before", async () => {
    const context = Object.assign(new EventEmitter(), { cookies: async () => [], pages: () => [] });
    const page = Object.assign(new EventEmitter(), { evaluate: async () => ({}), url: () => "https://shop.example/", isClosed: () => false });
    const collector = new WhiteboxCollector(context as unknown as BrowserContext, page as unknown as Page);
    const request = (url: string) => ({
      url: () => url,
      method: () => "GET",
      resourceType: () => "image",
      headers: () => ({}),
      failure: () => null,
      postData: () => null,
    });
    collector.attach();
    page.emit("request", request("https://shop.example/a.png"));
    collector.detach();
    page.emit("request", request("https://shop.example/later.png"));

    const { network } = await collector.collect();
    expect(network.requests.map((r) => r.url)).toEqual(["https://shop.example/a.png"]);
  });

  it("the console listener takes all of its own off", () => {
    const page = new EventEmitter();
    const seen: ConsoleError[] = [];
    const stop = listenForConsoleErrors(page as unknown as Page, (entry) => void seen.push(entry));
    expect(listeners(page)).toBeGreaterThan(2);
    page.emit("pageerror", new Error("first"));
    stop();
    expect(listeners(page)).toBe(0);
    page.emit("pageerror", new Error("second"));
    expect(seen).toHaveLength(1);
  });

  it("the performance collector takes its script off new documents, and can be attached again", async () => {
    const dispose = vi.fn(async () => undefined);
    const addInitScript = vi.fn(async () => ({ dispose }));
    const page = { addInitScript, evaluate: vi.fn(async () => undefined) };
    const collector = new PerformanceSignalCollector(page as unknown as Page);

    await collector.attach();
    await collector.detach();
    expect(dispose).toHaveBeenCalledTimes(1);
    await collector.detach();
    expect(dispose).toHaveBeenCalledTimes(1);

    await collector.attach();
    expect(addInitScript).toHaveBeenCalledTimes(2);
  });
});
