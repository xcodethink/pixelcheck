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
function openingPage(browser = "chromium") {
  const events = new EventEmitter();
  let finish: (r: unknown) => void = () => undefined;
  let end: (e: Error) => void = () => undefined;
  const page = Object.assign(events, {
    mainFrame: () => MAIN,
    context: () => ({ browser: () => ({ browserType: () => ({ name: () => browser }) }) }),
    goto: vi.fn(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          end = reject;
        }),
    ),
  });
  const request = (over: { nav?: boolean; frame?: unknown; error?: string; url?: string } = {}) => ({
    isNavigationRequest: () => over.nav ?? true,
    frame: () => over.frame ?? MAIN,
    failure: () => ({ errorText: over.error ?? "net::ERR_CONTENT_LENGTH_MISMATCH" }),
    url: () => over.url ?? "http://site.example/half",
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

  // WebKit's, on macOS, Linux and Windows.
  it.each(["The network connection was lost.", "Connection terminated unexpectedly", "Transferred a partial file"])(
    "says that it was in the middle of the page where the browser has the same words for both: %s",
    async (error) => {
      const { page, events, request } = openingPage();
      const opening = gotoUnlessDropped(page, "http://site.example/half");
      events.emit("requestfailed", request({ error }));
      const words = error.replace(/\.$/, "");
      expect(await stateAfterASecond(opening)).toBe(`page.goto: ${words} in the middle of the page at http://site.example/half`);
    },
  );

  /** A console message, as Playwright has it. */
  const said = (text: string, over: { type?: string; url?: string } = {}) => ({
    text: () => text,
    type: () => over.type ?? "error",
    location: () => ({ url: over.url ?? "" }),
  });
  const REFUSED_PORT = "Not allowed to use restricted network port 1: http://127.0.0.1:1/";

  it("fails when WebKit only says in the console that it does not open the port", async () => {
    const { page, events } = openingPage("webkit");
    const opening = gotoUnlessDropped(page, "http://127.0.0.1:1/");
    events.emit("console", said(REFUSED_PORT));
    expect(await stateAfterASecond(opening)).toBe("page.goto: Not allowed to use restricted network port 1: http://127.0.0.1:1/");
    expect(events.listenerCount("console")).toBe(0);
  });

  it.each([
    ["a script of the page writes the same", said(REFUSED_PORT, { url: "http://site.example/app.js" })],
    ["the page asks for something on such a port", said("Not allowed to use restricted network port 9: http://127.0.0.1:9/x.png")],
    ["the console has another message", said("Failed to load resource")],
  ])("goes on waiting when %s", async (_what, message) => {
    const { page, events } = openingPage("webkit");
    const opening = gotoUnlessDropped(page, "http://127.0.0.1:1/");
    events.emit("console", message);
    expect(await stateAfterASecond(opening)).toBe("still opening");
  });

  it.each([
    ["an image", { nav: false }],
    ["a frame's document", { frame: CHILD }],
    ["a request the page gave up", { error: "net::ERR_ABORTED" }],
    ["a request the page gave up in Firefox", { error: "NS_BINDING_ABORTED" }],
    ["a request the page gave up in WebKit", { error: "cancelled" }],
    ["a download the page started in WebKit", { error: "Frame load interrupted" }],
    ["a request without a page for an answer in WebKit", { error: "Aborted: 204 No Content" }],
  ])("goes on waiting when %s fails", async (_what, over) => {
    const { page, events, request } = openingPage();
    const opening = gotoUnlessDropped(page, "http://site.example/");
    events.emit("requestfailed", request(over));
    expect(await stateAfterASecond(opening)).toBe("still opening");
  });

  describe("when the page goes elsewhere before it has loaded, and is stopped", () => {
    const ELSEWHERE = "http://elsewhere.example/";
    const isStopped = (url: string): boolean => url.startsWith(ELSEWHERE);
    // As Chromium says it, and WebKit on macOS, on Linux, and in words nobody has seen yet.
    const words = ["net::ERR_ABORTED", "cancelled", "Load request cancelled", "", "Something new"];

    it.each(words)("ends, whatever the browser calls it: %j", async (error) => {
      const { page, events, request } = openingPage();
      const opening = gotoUnlessDropped(page, "http://site.example/", undefined, isStopped);
      const stopped = request({ url: ELSEWHERE, error });
      events.emit("request", stopped);
      events.emit("requestfailed", stopped);
      expect(await stateAfterASecond(opening)).toContain(`at ${ELSEWHERE}`);
      expect(events.listenerCount("requestfailed") + events.listenerCount("request")).toBe(0);
    });

    it.each([
      ["a download or another address the page gave up", { url: "http://site.example/file.csv", error: "net::ERR_ABORTED" }, undefined],
      ["a frame of it", { url: ELSEWHERE, frame: CHILD, error: "net::ERR_ABORTED" }, undefined],
      // The browser still tells when the network is idle.
      ["the page, and the wait is for the network", { url: ELSEWHERE, error: "net::ERR_ABORTED" }, { waitUntil: "networkidle" as const }],
    ])("goes on waiting when it was %s", async (_what, over, options) => {
      const { page, events, request } = openingPage();
      const opening = gotoUnlessDropped(page, "http://site.example/", options, isStopped);
      events.emit("requestfailed", request(over));
      expect(await stateAfterASecond(opening)).toBe("still opening");
    });

    it("goes on waiting for the page it goes to instead", async () => {
      const { page, events, request, finish } = openingPage();
      const opening = gotoUnlessDropped(page, "http://site.example/", undefined, isStopped);
      events.emit("requestfailed", request({ url: ELSEWHERE, error: "net::ERR_ABORTED" }));
      events.emit("request", request({ url: "http://site.example/slow" }));
      expect(await stateAfterASecond(opening)).toBe("still opening");
      finish("the response");
      await expect(opening).resolves.toBe("the response");
    });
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
