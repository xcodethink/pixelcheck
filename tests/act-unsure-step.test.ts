/**
 * `act` when a step's time runs out after the page got it, and when the
 * call is cancelled between two steps, with a stand-in page.
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "playwright";

import { runInCallScope } from "../src/core/call-scope.js";
import { PageNotAnsweringError } from "../src/core/page-read-limit.js";
import { act, type ActStep, type PlaywrightOpenFn } from "../src/core/primitives/act.js";
import { ActResultSchema } from "../src/core/result-schema.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const SENT = [
  "page.click: Timeout 300ms exceeded.",
  "Call log:",
  "  - waiting for locator('#order')",
  "  - attempting click action",
  "    - performing click action",
].join("\n");

let workspace: string;
let page: EventEmitter & Record<string, ReturnType<typeof vi.fn>>;
let closed: number;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "act-unsure-"));
  closed = 0;
  page = Object.assign(new EventEmitter(), {
    url: vi.fn(() => "https://shop.example/cart"),
    context: vi.fn(() => ({})),
    title: vi.fn(async () => "Cart"),
    screenshot: vi.fn(async () => PNG),
    waitForTimeout: vi.fn(async () => undefined),
    click: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => {
      throw new Error("no page scripting in this stand-in");
    }),
  }) as never;
});
afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

const open: PlaywrightOpenFn = async (cfg) => {
  cfg.onPage?.(page as unknown as Page);
  return { page: page as unknown as Page, context: null, consoleErrors: [], close: async () => void closed++ };
};
const run = (steps: ActStep[], more: object = {}) =>
  act({ url: "https://shop.example/cart", steps, waitFor: "load", includeDom: false, artifactsRoot: workspace, _open: open, ...more });

describe("act: a step whose time ran out after the page got it", () => {
  beforeEach(() => {
    page.click!.mockRejectedValue(new Error(SENT));
  });

  it("carries the code on the step and on the call, and is not tried again", async () => {
    const r = await run([{ type: "click", selector: "#order" }, { type: "click", selector: "#next" }]);
    expect(page.click).toHaveBeenCalledTimes(1);
    expect(r.steps[0]).toMatchObject({ status: "error", error_code: "timeout_maybe_applied" });
    expect(r.steps[1]).toMatchObject({ status: "skipped" });
    expect(r).toMatchObject({ status: "error", error_code: "timeout_maybe_applied" });
    expect(r.error).toMatch(/^step 0 \(click\): Click on #order did not finish within 300 ms, and it may have taken effect/);
    expect(ActResultSchema.parse(r)).toMatchObject({ error_code: "timeout_maybe_applied" });
  });

  it("says so also when the page then answers no read", async () => {
    page.title!.mockRejectedValue(new PageNotAnsweringError("reading its title", 10_000));
    const r = await run([{ type: "click", selector: "#order" }]);
    expect(r.error).toMatch(/^step 0 \(click\): Click on #order did not finish/);
    expect(r.error_code).toBe("timeout_maybe_applied");
  });

  it("an ordinary failure has no code, and a read that fails after it is the call's error as before", async () => {
    page.click!.mockRejectedValue(new Error("page.click: Timeout 300ms exceeded.\nCall log:\n  - waiting for locator('#order')"));
    const plain = await run([{ type: "click", selector: "#order" }]);
    expect(plain.steps[0]!.error).toMatch(/^No element matches #order/);
    expect("error_code" in plain || "error_code" in plain.steps[0]!).toBe(false);

    page.title!.mockRejectedValue(new PageNotAnsweringError("reading its title", 10_000));
    expect((await run([{ type: "click", selector: "#order" }])).error).toMatch(/^The page did not answer within 10 s/);
  });
});

describe("act: a page that stays open after the call", () => {
  it("has no dialog listener left, also when the call fails", async () => {
    await run([{ type: "click", selector: "#a" }]);
    expect(page.listenerCount("dialog")).toBe(0);
    page.title!.mockRejectedValue(new PageNotAnsweringError("reading its title", 10_000));
    await run([{ type: "click", selector: "#a" }]);
    expect(page.listenerCount("dialog")).toBe(0);
    const failing: PlaywrightOpenFn = async (cfg) => {
      cfg.onPage?.(page as unknown as Page);
      throw new Error("no page");
    };
    await run([], { _open: failing });
    expect(page.listenerCount("dialog")).toBe(0);
    expect(closed).toBe(2);
  });

  it("gets no further step once the call is cancelled", async () => {
    const cancel = new AbortController();
    page.click!.mockImplementationOnce(async () => cancel.abort("the client went away"));
    const r = await runInCallScope(cancel.signal, () =>
      run([{ type: "click", selector: "#a" }, { type: "click", selector: "#b" }]),
    );
    expect(page.click).toHaveBeenCalledTimes(1);
    expect(page.screenshot).not.toHaveBeenCalled();
    expect(r.error).toMatch(/^The tool call was cancelled/);
    expect(closed).toBe(1);
  });

  it("is let go of at once when the call is cancelled during a wait step", async () => {
    const cancel = new AbortController();
    page.waitForTimeout!.mockReturnValueOnce(new Promise(() => undefined));
    setTimeout(() => cancel.abort(), 20);
    const r = await runInCallScope(cancel.signal, () => run([{ type: "wait", ms: 60_000 }, { type: "click", selector: "#b" }]));
    expect(page.click).not.toHaveBeenCalled();
    expect(r.error).toMatch(/^The tool call was cancelled/);
  });

  it("passes the cancel to the actions that wait for an element", async () => {
    const cancel = new AbortController();
    await runInCallScope(cancel.signal, () => run([{ type: "click", selector: "#a" }]));
    expect(page.click).toHaveBeenCalledWith("#a", { timeout: 30_000, strict: true, signal: cancel.signal });
    await run([{ type: "click", selector: "#a" }]);
    expect(page.click).toHaveBeenLastCalledWith("#a", { timeout: 30_000, strict: true });
  });
});
