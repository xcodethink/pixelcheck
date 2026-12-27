/**
 * Opening a page right after another address failed.
 *
 * Chromium shows its own error page for an address it cannot open, and that
 * page can still be arriving when the next navigation starts: the next one
 * then fails with "interrupted by another navigation to
 * chrome-error://chromewebdata/", though its address is fine. `gotoChecked`
 * tries again once in that case, and in no other. The real browser is
 * covered in tests/integration/goto-after-error-page.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

import { gotoChecked } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import { runWithNetGuard } from "../src/core/net-guard/scope.js";

const policy: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };
const URL_ = "http://site.example/";

const interruptedBy = (target: string): Error =>
  new Error(`page.goto: Navigation to "${URL_}" is interrupted by another navigation to "${target}"\nCall log:\n  - navigating`);

/** A page whose goto gives each outcome in turn, and whose failures are followed by the browser's error page. */
function fakePage(outcomes: Array<Error | "ok">) {
  const main = { url: () => "chrome-error://chromewebdata/" };
  const listeners = new Set<(frame: unknown) => void>();
  const goto = vi.fn(async (_url: string, _options?: unknown) => {
    const next = outcomes.shift();
    if (next === undefined) throw new Error("goto was called too often");
    if (next !== "ok") {
      setTimeout(() => listeners.forEach((fn) => fn(main)), 20);
      throw next;
    }
    return { url: () => URL_, headers: () => ({}), request: () => ({ redirectedFrom: () => null }) };
  });
  const page = {
    goto,
    on: (event: string, fn: (frame: unknown) => void) => event === "framenavigated" && listeners.add(fn),
    off: (_event: string, fn: (frame: unknown) => void) => listeners.delete(fn),
    mainFrame: () => main,
    waitForURL: async () => undefined,
  };
  return { page: page as never, goto, listeners };
}

for (const [where, run] of [
  ["outside a guard scope", <T>(fn: () => Promise<T>) => fn()],
  ["inside a guard scope", <T>(fn: () => Promise<T>) => runWithNetGuard(policy, fn).result],
] as const) {
  describe(`gotoChecked ${where}`, () => {
    it("tries once more when the browser's error page got in the way", async () => {
      const { page, goto } = fakePage([interruptedBy("chrome-error://chromewebdata/"), "ok"]);
      const res = await run(() => gotoChecked(page, URL_, { timeout: 5000, waitUntil: "load" }));
      expect(res?.url()).toBe(URL_);
      expect(goto).toHaveBeenCalledTimes(2);
      expect(goto.mock.calls[1]![1]).toMatchObject({ waitUntil: "load" });
    });

    it("does not try a third time", async () => {
      const { page, goto } = fakePage([
        interruptedBy("chrome-error://chromewebdata/"),
        interruptedBy("chrome-error://chromewebdata/"),
        "ok",
      ]);
      await expect(run(() => gotoChecked(page, URL_))).rejects.toThrow("interrupted by another navigation");
      expect(goto).toHaveBeenCalledTimes(2);
    });

    it("does not try again when the navigation failed for another reason", async () => {
      for (const error of [
        new Error("page.goto: net::ERR_NAME_NOT_RESOLVED at http://site.example/"),
        new Error("page.goto: Timeout 5000ms exceeded."),
        interruptedBy("http://elsewhere.example/"),
        // The address asked for is a page's text, not what interrupted it.
        new Error('page.goto: net::ERR_ABORTED at http://site.example/?next=chrome-error://x is interrupted by nothing'),
      ]) {
        const { page, goto } = fakePage([error, "ok"]);
        await expect(run(() => gotoChecked(page, URL_))).rejects.toThrow(error.message.split("\n")[0]!);
        expect(goto).toHaveBeenCalledTimes(1);
      }
    });

    it.each([
      "net::ERR_NAME_NOT_RESOLVED",
      "NS_ERROR_UNKNOWN_HOST",
      "SSL_ERROR_UNKNOWN",
      "SEC_ERROR_UNKNOWN_ISSUER",
    ])("throws a failure once the browser shows its error page, and stops watching: %s", async (reason) => {
      const { page, listeners } = fakePage([new Error(`page.goto: ${reason} at http://site.example/`)]);
      const started = performance.now();
      await expect(run(() => gotoChecked(page, URL_))).rejects.toThrow(reason);
      const took = performance.now() - started;
      expect(took).toBeGreaterThan(15);
      expect(took).toBeLessThan(1000);
      expect(listeners.size).toBe(0);
    });

    it("says that Firefox refuses the port, where Playwright says the address got in its own way", async () => {
      const firefox = { browser: () => ({ browserType: () => ({ name: () => "firefox" }) }) };
      const itself = (documentUri: string): never =>
        Object.assign(fakePage([interruptedBy(URL_)]).page as object, {
          context: () => firefox,
          url: () => URL_,
          evaluate: async () => documentUri,
        }) as never;
      const denied = itself("about:neterror?e=deniedPortAccess&u=http%3A//site.example/");
      await expect(run(() => gotoChecked(denied, URL_))).rejects.toThrow(/^page\.goto: NS_ERROR_PORT_ACCESS_NOT_ALLOWED at http:\/\/site\.example\/$/);
      // A page that loads itself again.
      await expect(run(() => gotoChecked(itself(URL_), URL_))).rejects.toThrow("interrupted by another navigation");
    });

    it("gives the second try only the time that is left", async () => {
      vi.useFakeTimers({ toFake: ["Date", "performance"] });
      try {
        const { page, goto } = fakePage(["ok"]);
        goto.mockImplementationOnce(async () => {
          vi.advanceTimersByTime(3000);
          throw interruptedBy("chrome-error://chromewebdata/");
        });
        await run(() => gotoChecked(page, URL_, { timeout: 5000 }));
        expect((goto.mock.calls[1]![1] as { timeout: number }).timeout).toBe(2000);
      } finally {
        vi.useRealTimers();
      }
    });
  });
}
