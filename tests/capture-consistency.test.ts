/**
 * Unit tests for the parts of src/core/page-capture.ts that keep a
 * result's screenshot and page reads in agreement:
 *
 * - `changeSinceCapture` says what became of the page after the screenshot
 *   began: nothing, a change to its title or content, or another page in its
 *   place; it never throws, and a page that does not answer is not taken as
 *   changed.
 * - `readWhole` reads a page again when another one took its place while it
 *   was read, and only then, and three times at most.
 * - `captureLayout` adds the viewport capture when the full-page capture is
 *   wider than the viewport at the page's pixel ratio, even when the scroll
 *   width says the page fits.
 *
 * The same behaviour in real Chromium is in
 * tests/integration/capture-consistency.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";

import { captureLayout, changeSinceCapture, readWhole, startCapture, type CaptureChange, type CaptureStart } from "../src/core/page-capture.js";
import { PAGE_READ_LIMIT_MS, PageNotAnsweringError } from "../src/core/page-read-limit.js";

/** A handle whose in-page read answers `answer`, or fails with it. */
function handle(answer: { changes: number; title: string } | Error | "never") {
  const dispose = vi.fn(async () => {});
  const evaluate = vi.fn(async () => {
    if (answer === "never") return new Promise(() => {});
    if (answer instanceof Error) throw answer;
    return answer;
  });
  return { handle: { evaluate, dispose } as unknown as NonNullable<CaptureStart["changes"]>, dispose };
}

const pageAt = (url: string) => ({ url: () => url }) as unknown as Page;

describe("changeSinceCapture", () => {
  const start = { url: "https://example.test/", title: "Orders" };

  it("is none when the address, the title and the content are as they were", async () => {
    const { handle: h, dispose } = handle({ changes: 0, title: "Orders" });
    expect(await changeSinceCapture(pageAt(start.url), { ...start, changes: h })).toBe("none");
    expect(dispose).toHaveBeenCalled();
  });

  it.each([
    ["the content changed", { changes: 3, title: "Orders" }, start.url, "content"],
    ["the title changed", { changes: 0, title: "Orders (2)" }, start.url, "content"],
    ["the place on the page changed", { changes: 0, title: "Orders" }, "https://example.test/#part-2", "content"],
    ["the address changed", { changes: 0, title: "Orders" }, "https://example.test/?page=2", "page"],
  ] as const)("when %s", async (_label, answer, url, change) => {
    const { handle: h } = handle(answer);
    expect(await changeSinceCapture(pageAt(url), { ...start, changes: h })).toBe(change);
  });

  it("is another page when the document it watched is gone, at the same address or not", async () => {
    for (const url of [start.url, "https://example.test/#part-2", "https://example.test/b"]) {
      const { handle: h } = handle(new Error("Execution context was destroyed, most likely because of a navigation"));
      expect(await changeSinceCapture(pageAt(url), { ...start, changes: h })).toBe("page");
    }
  });

  it("compares only the address when no count could be started", async () => {
    expect(await changeSinceCapture(pageAt(start.url), { ...start, changes: null })).toBe("none");
    expect(await changeSinceCapture(pageAt("https://example.test/b"), { ...start, changes: null })).toBe("page");
  });

  it("is none, and returns, when the page does not answer", async () => {
    vi.useFakeTimers();
    try {
      const { handle: h } = handle("never");
      const pending = changeSinceCapture(pageAt(start.url), { ...start, changes: h });
      await vi.advanceTimersByTimeAsync(PAGE_READ_LIMIT_MS + 1);
      expect(await pending).toBe("none");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("startCapture", () => {
  const page = (over: object): Page => ({ url: () => "https://example.test/", title: async () => "Orders", ...over }) as unknown as Page;

  it("starts no count on a page that cannot hold one, and does not throw", async () => {
    expect(await startCapture(page({}), "https://asked.test/")).toEqual({ url: "https://example.test/", title: "Orders", changes: null });
    const failing = page({
      evaluateHandle: async () => {
        throw new Error("Target page, context or browser has been closed");
      },
    });
    expect((await startCapture(failing, "https://asked.test/")).changes).toBeNull();
  });

  it("gives the address that was asked for when the page has none", async () => {
    const gone = page({
      url: () => {
        throw new Error("gone");
      },
    });
    expect((await startCapture(gone, "https://asked.test/")).url).toBe("https://asked.test/");
    expect((await startCapture(page({ url: () => "" }), "https://asked.test/")).url).toBe("https://asked.test/");
  });

  it("reads the address and the title once the count runs: a page on its way elsewhere is read where it arrives", async () => {
    let arrived = false;
    const { handle: h } = handle({ changes: 0, title: "Account" });
    const start = await startCapture(
      page({
        url: () => (arrived ? "https://example.test/account" : "https://example.test/login"),
        title: async () => (arrived ? "Account" : "Sign in"),
        evaluateHandle: async () => {
          arrived = true;
          return h;
        },
      }),
      "https://example.test/login",
    );
    expect(start).toEqual({ url: "https://example.test/account", title: "Account", changes: h });
  });

  it("says that a page does not answer after one wait, not one per read", async () => {
    vi.useFakeTimers();
    try {
      const pending = startCapture(page({ evaluateHandle: () => new Promise(() => {}) }), "https://asked.test/").catch((err: unknown) => err);
      await vi.advanceTimersByTimeAsync(PAGE_READ_LIMIT_MS + 1);
      expect(await pending).toBeInstanceOf(PageNotAnsweringError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("readWhole", () => {
  /** A page that asks for another document while it is read for the nth time, for each n in `asksIn`. */
  const reading = (changes: CaptureChange[], settled = true, asksIn: number[] = []) => {
    const did: string[] = [];
    const page = Object.assign(new EventEmitter(), { mainFrame: () => frame }) as unknown as Page & EventEmitter;
    const frame = {};
    const request = { isNavigationRequest: () => true, frame: () => frame, resourceType: () => "document" };
    let n = 0;
    const result = readWhole(page, {
      read: async () => {
        did.push("read");
        if (asksIn.includes(++n)) page.emit("request", request);
        return changes.shift()!;
      },
      settle: async () => {
        did.push("settle");
        return settled;
      },
    });
    return result.then((r) => {
      expect(page.listenerCount("request")).toBe(0);
      return { ...r, did };
    });
  };

  it("reads once a page that stays, whether its content changes or not", async () => {
    expect(await reading(["none"])).toEqual({ again: false, changing: false, did: ["read"] });
    expect(await reading(["content"])).toEqual({ again: false, changing: true, did: ["read"] });
  });

  it("reads again, once it has settled, the page that took its place", async () => {
    expect(await reading(["page", "none"])).toEqual({ again: true, changing: false, did: ["read", "settle", "read"] });
  });

  it("reads again a page that asked for another document, whatever its address and content say", async () => {
    // The answer to a form comes at the address of the form, and may have only begun to arrive.
    expect(await reading(["none", "none"], true, [1])).toEqual({ again: true, changing: false, did: ["read", "settle", "read"] });
    expect(await reading(["content", "none"], true, [1])).toMatchObject({ again: true, changing: false });
  });

  it("reads the third page when the second one was on its way to it", async () => {
    // Read twice only, a reply had the address of the second page and the text of the third.
    const did = ["read", "settle", "read", "settle", "read"];
    expect(await reading(["page", "page", "none"])).toEqual({ again: true, changing: false, did });
    expect(await reading(["none", "none", "none"], true, [1, 2])).toEqual({ again: true, changing: false, did });
  });

  it("says so when that one had not settled, or changed as well, and does not go on for ever", async () => {
    expect(await reading(["page", "none"], false)).toMatchObject({ again: true, changing: true });
    expect(await reading(["page", "content"])).toMatchObject({ again: true, changing: true });
    expect(await reading(["page", "page", "page", "none"])).toEqual({ again: true, changing: true, did: ["read", "settle", "read", "settle", "read"] });
    expect(await reading(["none", "none", "none", "none"], true, [1, 2, 3])).toMatchObject({ again: true, changing: true });
  });
});

/** The first 33 bytes of a PNG: signature plus an IHDR chunk with the given size. */
function pngHeader(width: number, height: number): Buffer {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

describe("captureLayout: a full-page capture wider than the viewport", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "capture-consistency-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A page that measures as given and answers a viewport capture. */
  function measured(m: Record<string, number>) {
    const shots: Array<{ fullPage?: boolean }> = [];
    const page = {
      evaluate: async () => m,
      screenshot: async (o: { fullPage?: boolean }) => {
        shots.push(o);
        return pngHeader(m.layoutViewportWidth! * (m.pixelRatio ?? 1), 812);
      },
    } as unknown as Page;
    return { page, shots };
  }
  const capture = (width: number) => ({ path: path.join(dir, "screenshot.png"), sha256: "m", bytes: 10, width, height: 4000 });

  it("adds a viewport capture although the scroll width fits", async () => {
    const { page, shots } = measured({ layoutViewportWidth: 375, layoutScrollWidth: 375, pixelRatio: 2 });
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: capture(1000) });
    expect(layout).toMatchObject({ viewport_width: 375, scroll_width: 375, horizontal_overflow: false });
    expect(shots).toEqual([{ fullPage: false, type: "png" }]);
    expect(layout!.viewport_screenshot).toMatchObject({ width: 750, height: 812 });
  });

  it.each([
    ["exactly the viewport at a pixel ratio of 2", { layoutViewportWidth: 375, layoutScrollWidth: 375, pixelRatio: 2 }, 750],
    ["the viewport at a pixel ratio of 2.625, rounded up", { layoutViewportWidth: 412, layoutScrollWidth: 412, pixelRatio: 2.625 }, 1082],
    ["the viewport, with no pixel ratio reported", { layoutViewportWidth: 1280, layoutScrollWidth: 1280 }, 1280],
  ] as const)("takes no extra capture when the full-page capture is %s", async (_label, m, width) => {
    const { page, shots } = measured(m);
    const layout = await captureLayout({ page, runDir: dir, fullPage: true, mainCapture: capture(width) });
    expect(shots).toEqual([]);
    expect(layout?.viewport_screenshot).toBeUndefined();
  });
});
