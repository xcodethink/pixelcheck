/**
 * Which failed requests end a navigation that is still waiting for the
 * page's load events (src/core/goto-dropped.ts). A real browser and a real
 * dropped connection are in tests/integration/dropped-connection.test.ts.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { describeError } from "../src/core/error-text.js";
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

  describe("when the page goes elsewhere before it has loaded, and there is no page there", () => {
    const FILE = "http://site.example/a.csv";
    const EMPTY = "http://site.example/empty";
    // The words of Chromium, Firefox and WebKit, and the order in which each tells of a download.
    const gaveUp = ["net::ERR_ABORTED", "NS_BINDING_ABORTED", "Frame load interrupted"];
    const answer = (req: unknown, status = 200) => ({ request: () => req, status: () => status });

    /** A page that has begun to open, for a caller that shows it as it stays. */
    function halfOpen(options?: { waitUntil: "load" | "domcontentloaded" | "networkidle" }, isStopped?: (url: string) => boolean) {
      const opening = openingPage();
      const { page, events, request } = opening;
      const stays = vi.fn();
      const going = gotoUnlessDropped(page, "http://site.example/", options, isStopped, stays);
      const own = answer(request({ url: "http://site.example/" }));
      events.emit("request", own.request());
      events.emit("response", own);
      /** The page asks for `url`, and what came of it is told in this order. */
      const goes = (url: string, order: Array<"response" | "download" | "requestfailed">, over: { status?: number; error?: string; frame?: unknown; file?: string } = {}) => {
        const req = request({ url, error: "net::ERR_ABORTED", ...over });
        events.emit("request", req);
        for (const event of order) {
          if (event === "response") events.emit(event, answer(req, over.status));
          else if (event === "download") events.emit(event, { url: () => over.file ?? url });
          else events.emit(event, req);
        }
      };
      return { ...opening, going, own, stays, goes };
    }

    it.each(gaveUp.flatMap((error) => [
      [error, "download last", ["response", "requestfailed", "download"] as const],
      [error, "download first", ["response", "download", "requestfailed"] as const],
    ]))("has the page as it is when it was a download: %s, %s", async (error, _order, order) => {
      const { going, own, stays, goes, events } = halfOpen();
      goes(FILE, [...order], { error });
      await stateAfterASecond(going);
      await expect(going).resolves.toBe(own);
      expect(stays.mock.calls).toEqual([[]]);
      for (const event of ["request", "requestfailed", "response", "download"]) expect(events.listenerCount(event), event).toBe(0);
    });

    it.each([
      [204, "No Content"],
      [205, "Reset Content"],
    ])("has the page as it is, and says why, when the answer was a %i", async (status, words) => {
      const { going, own, stays, goes } = halfOpen();
      goes(EMPTY, ["response", "requestfailed"], { status });
      await stateAfterASecond(going);
      await expect(going).resolves.toBe(own);
      expect(stays.mock.calls).toEqual([[expect.stringContaining(`the page went on to an address that answered ${status} ${words}. It stayed as it was then`)]]);
    });

    it.each([
      ["a download in a frame of it", FILE, ["response", "download", "requestfailed"], { frame: CHILD }],
      ["a frame of it that got no content", EMPTY, ["response", "requestfailed"], { frame: CHILD, status: 204 }],
      ["an address the page gave up itself, while a frame started a download", "http://site.example/next", ["download", "requestfailed"], { file: FILE }],
    ] as const)("goes on waiting when it was %s", async (_what, url, order, over) => {
      const { going, stays, goes } = halfOpen();
      goes(url, [...order], over);
      expect(await stateAfterASecond(going)).toBe("still opening");
      expect(stays).not.toHaveBeenCalled();
    });

    it.each([
      [FILE, ["response", "requestfailed", "download"], 200],
      [EMPTY, ["response", "requestfailed"], 204],
    ] as const)("goes on waiting for the network, which the browser still tells of, and then fails in its words: %s", async (url, order, status) => {
      const { going, goes, end } = halfOpen({ waitUntil: "networkidle" });
      goes(url, [...order], { status });
      expect(await stateAfterASecond(going)).toBe("still opening");
      end(new Error("page.goto: Timeout 5000ms exceeded."));
      await expect(going).rejects.toThrow(/^page\.goto: Timeout 5000ms exceeded\.$/);
    });

    describe("and the browser ends the navigation itself, as Firefox now and then does", () => {
      const GIVEN_UP = "page.goto: NS_BINDING_ABORTED; maybe frame was detached?\nCall log:\n  - navigating";

      it.each([
        ["before it is known that the page stays", false],
        ["after it", true],
      ])("has the page as it is all the same: %s", async (_when, known) => {
        const { going, own, stays, goes, end } = halfOpen();
        const elsewhere = () => goes(EMPTY, ["response", "requestfailed"], { status: 204, error: "NS_BINDING_ABORTED" });
        if (known) elsewhere();
        end(new Error(GIVEN_UP));
        await vi.advanceTimersByTimeAsync(100);
        if (!known) elsewhere();
        await stateAfterASecond(going);
        await expect(going).resolves.toBe(own);
        expect(stays.mock.calls).toEqual([[expect.stringContaining("the page went on to an address that answered 204 No Content")]]);
      });

      it("fails in the browser's words, a moment later, when nothing says that the page stays", async () => {
        const { going, stays, end } = halfOpen();
        end(new Error(GIVEN_UP));
        expect(await stateAfterASecond(going)).toBe("still opening");
        expect(await stateAfterASecond(going)).toBe(GIVEN_UP);
        expect(stays).not.toHaveBeenCalled();
      });

      it("fails at once when it was not given up, the wait is for the network, or the page had not begun to open", async () => {
        const failed = halfOpen();
        failed.end(new Error("page.goto: NS_ERROR_CONNECTION_REFUSED"));
        await expect(failed.going).rejects.toThrow("NS_ERROR_CONNECTION_REFUSED");

        const quiet = halfOpen({ waitUntil: "networkidle" });
        quiet.end(new Error(GIVEN_UP));
        expect(await stateAfterASecond(quiet.going)).toBe(GIVEN_UP);

        const { page, end } = openingPage();
        const opening = gotoUnlessDropped(page, "http://site.example/", undefined, undefined, () => undefined);
        end(new Error(GIVEN_UP));
        await expect(opening).rejects.toThrow("NS_BINDING_ABORTED");
      });
    });

    it("goes on waiting for the page it goes to after that", async () => {
      const { going, goes, stays, events, request, finish } = halfOpen();
      goes(FILE, ["response", "requestfailed", "download"]);
      events.emit("request", request({ url: "http://site.example/thanks" }));
      expect(await stateAfterASecond(going)).toBe("still opening");
      finish("the response");
      await expect(going).resolves.toBe("the response");
      expect(stays).not.toHaveBeenCalled();
    });

    it("says that it was stopped when PixelCheck kept it from there, whatever it would have been", async () => {
      const { going, goes, stays } = halfOpen(undefined, (url) => url === EMPTY);
      goes(EMPTY, ["response", "requestfailed"], { status: 204 });
      expect(await stateAfterASecond(going)).toBe(`page.goto: stopped at ${EMPTY}`);
      expect(stays).not.toHaveBeenCalled();
    });

    it("leaves a caller that does not ask for such a page waiting, as an audit does", async () => {
      const { page, events, request } = openingPage();
      const opening = gotoUnlessDropped(page, "http://site.example/");
      events.emit("response", answer(request({ url: "http://site.example/" })));
      const file = request({ url: FILE, error: "net::ERR_ABORTED" });
      events.emit("requestfailed", file);
      events.emit("download", { url: () => FILE });
      expect(await stateAfterASecond(opening)).toBe("still opening");
    });
  });

  describe("when the address itself has no page", () => {
    const EMPTY = "http://site.example/empty";
    const refused = "page.goto: net::ERR_ABORTED at http://site.example/empty\nCall log:\n  - navigating";
    async function errorOf(status: number, stays?: () => void): Promise<string> {
      const { page, events, request, end } = openingPage();
      const opening = gotoUnlessDropped(page, EMPTY, undefined, undefined, stays);
      const req = request({ url: EMPTY, error: "net::ERR_ABORTED" });
      events.emit("request", req);
      events.emit("response", { request: () => req, status: () => status });
      events.emit("requestfailed", req);
      end(new Error(refused));
      return stateAfterASecond(opening);
    }

    it.each([
      [204, "No Content"],
      [205, "Reset Content"],
    ])("says so in one sentence, for a %i", async (status, words) => {
      const error = await errorOf(status, () => undefined);
      expect(error.split("\n")).toEqual([
        `${EMPTY} answered ${status} ${words}, so it has no page to show.`,
        `Detail: page.goto: net::ERR_ABORTED at ${EMPTY}`,
      ]);
      // Kept as it is by what words a failure for the reply.
      expect(describeError(new Error(error), { url: EMPTY })).toBe(error);
    });

    it("says what the browser says when there was something, and to a caller that does not ask", async () => {
      expect(await errorOf(200, () => undefined)).toBe(refused);
      expect(await errorOf(204)).toBe(refused);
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
