/**
 * Which failed requests end a navigation that is still waiting for the
 * page's load events (src/core/goto-dropped.ts). A real browser and a real
 * dropped connection are in tests/integration/dropped-connection.test.ts.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gotoUnlessDropped } from "../src/core/goto-dropped.js";

const MAIN = { name: "main" };
const CHILD = { name: "child" };

/** A page whose goto stays open until `finish` or `end` is called. */
function openingPage() {
  const events = new EventEmitter();
  let finish: (r: unknown) => void = () => undefined;
  let end: (e: Error) => void = () => undefined;
  const page = Object.assign(events, {
    mainFrame: () => MAIN,
    goto: vi.fn(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          end = reject;
        }),
    ),
  });
  const request = (over: { nav?: boolean; frame?: unknown; error?: string } = {}) => ({
    isNavigationRequest: () => over.nav ?? true,
    frame: () => over.frame ?? MAIN,
    failure: () => ({ errorText: over.error ?? "net::ERR_CONTENT_LENGTH_MISMATCH" }),
    url: () => "http://site.example/half",
  });
  return { page: page as never, events, request, finish: (r: unknown) => finish(r), end: (e: Error) => end(e) };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** How the navigation stands after a second. */
async function stateAfterASecond(opening: Promise<unknown>): Promise<string> {
  let state = "still opening";
  opening.then(
    () => (state = "opened"),
    (err: Error) => (state = err.message),
  );
  await vi.advanceTimersByTimeAsync(1_000);
  return state;
}

describe("gotoUnlessDropped", () => {
  it("fails when the page's own request fails after its answer began", async () => {
    const { page, events, request } = openingPage();
    const opening = gotoUnlessDropped(page, "http://site.example/half");
    events.emit("requestfailed", request());
    expect(await stateAfterASecond(opening)).toBe("page.goto: net::ERR_CONTENT_LENGTH_MISMATCH at http://site.example/half");
    expect(events.listenerCount("requestfailed") + events.listenerCount("request")).toBe(0);
  });

  it.each([
    ["an image", { nav: false }],
    ["a frame's document", { frame: CHILD }],
    ["a request the page gave up", { error: "net::ERR_ABORTED" }],
    ["a request the page gave up in Firefox", { error: "NS_BINDING_ABORTED" }],
  ])("goes on waiting when %s fails", async (_what, over) => {
    const { page, events, request } = openingPage();
    const opening = gotoUnlessDropped(page, "http://site.example/");
    events.emit("requestfailed", request(over));
    expect(await stateAfterASecond(opening)).toBe("still opening");
  });

  it("goes on waiting when the page moves on to another document", async () => {
    const { page, events, request, finish } = openingPage();
    const opening = gotoUnlessDropped(page, "http://site.example/");
    events.emit("requestfailed", request());
    events.emit("request", request());
    expect(await stateAfterASecond(opening)).toBe("still opening");
    finish("the response");
    await expect(opening).resolves.toBe("the response");
  });

  it("reports the browser's own error when it comes at the same time", async () => {
    const { page, events, request, end } = openingPage();
    const opening = gotoUnlessDropped(page, "http://site.example/");
    events.emit("requestfailed", request());
    end(new Error("page.goto: net::ERR_EMPTY_RESPONSE at http://site.example/"));
    expect(await stateAfterASecond(opening)).toContain("ERR_EMPTY_RESPONSE");
  });
});
