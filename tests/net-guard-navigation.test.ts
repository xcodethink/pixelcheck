/**
 * gotoChecked: a document the network guard refused fails the navigation.
 *
 * The guard records what it refuses in the call's scope; these tests stand
 * in for it by recording into the scope from a fake page's goto, the way
 * the guard's proxy does before it answers, and the fake page reports its
 * top-level requests the way Playwright's page events do. The real browser
 * and proxy are covered in
 * tests/integration/playwright/guard-refused-page.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

import { gotoChecked, GuardRefusedPageError, throwIfGuardRefused } from "../src/core/net-guard/navigation.js";
import type { NetGuardPolicy } from "../src/core/net-guard/policy.js";
import type { BlockedRequest } from "../src/core/net-guard/proxy.js";
import { currentNetGuard, runWithNetGuard } from "../src/core/net-guard/scope.js";

const policy: NetGuardPolicy = { allowPrivate: false, allowHosts: [], upstream: { noProxy: [] } };

interface FakeResponse {
  url: () => string;
  headers: () => Record<string, string>;
}

function response(url: string, headers: Record<string, string> = {}): FakeResponse {
  return { url: () => url, headers: () => headers };
}

const TOP = { frame: "top" };
const CHILD = { frame: "child" };

/**
 * A request the page makes, as its page events report it: answered (with
 * these headers), failed (with this error text), or still pending.
 */
interface Hop {
  url: string;
  frame?: object;
  redirected?: boolean;
  headers?: Record<string, string>;
  failure?: string;
  pending?: boolean;
}

interface Moves {
  blocks?: BlockedRequest[];
  hops?: Hop[];
}

/**
 * A page whose goto records `blocks` in the current guard scope and reports
 * `hops` as page events, then answers or throws. `settle()` does the same
 * for what the page does after it loaded.
 */
function fakePage(outcome: Moves & { answer?: FakeResponse | null; error?: Error; afterLoad?: Moves }, browser = "chromium") {
  const visited: string[] = [];
  const listeners: Record<string, Array<(x: unknown) => void>> = {};
  const emit = (event: string, x: unknown): void => {
    for (const fn of listeners[event] ?? []) fn(x);
  };
  const play = (moves: Moves): void => {
    for (const b of moves.blocks ?? []) currentNetGuard()?.blocked.push(b);
    for (const hop of moves.hops ?? []) {
      const req = {
        url: () => hop.url,
        isNavigationRequest: () => true,
        frame: () => hop.frame ?? TOP,
        redirectedFrom: () => (hop.redirected ? {} : null),
        failure: () => (hop.failure ? { errorText: hop.failure } : null),
      };
      emit("request", req);
      if (hop.pending) continue;
      if (hop.failure) emit("requestfailed", req);
      else emit("response", { url: () => hop.url, headers: () => hop.headers ?? {}, request: () => req });
    }
  };
  const goto = vi.fn(async (url: string) => {
    visited.push(url);
    if (url === "about:blank") return null;
    play(outcome);
    if (outcome.error) throw outcome.error;
    return outcome.answer ?? null;
  });
  const on = (event: string, fn: (x: unknown) => void): void => {
    (listeners[event] ??= []).push(fn);
  };
  const context = () => ({ browser: () => ({ browserType: () => ({ name: () => browser }) }) });
  const page = { goto, on, mainFrame: () => TOP, context };
  return { page: page as never, visited, settle: () => play(outcome.afterLoad ?? {}) };
}

const META: BlockedRequest = { target: "http://169.254.169.254/latest/meta-data/iam/", cls: "metadata" };
const META_403 = response("http://169.254.169.254/latest/meta-data/iam/", { "x-pixelcheck-blocked": "metadata" });

async function inScope<T>(fn: () => Promise<T>): Promise<T> {
  return runWithNetGuard(policy, fn).result;
}

describe("gotoChecked", () => {
  it("fails when the guard answered for a document it redirected to, and leaves the page", async () => {
    const { page, visited } = fakePage({ blocks: [META], answer: META_403 });
    const err = await inScope(() => gotoChecked(page, "http://127.0.0.1:3000/go")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    const [head, detail, ...rest] = (err as Error).message.split("\n");
    expect(head).toBe(
      "Could not open http://127.0.0.1:3000/go: PixelCheck's network guard refused http://169.254.169.254 " +
        "(a cloud metadata endpoint), so there is no page to read. Retrying will not help.",
    );
    expect(detail).toBe("Detail: the page redirected there, and the guard answered 403 in its place.");
    expect(rest).toEqual([]);
    expect(visited).toEqual(["http://127.0.0.1:3000/go", "about:blank"]);
  });

  it("says the guard answered in its place when the URL itself was refused", async () => {
    const lan: BlockedRequest = { target: "http://10.0.0.1/", cls: "private" };
    const { page } = fakePage({ blocks: [lan], answer: response("http://10.0.0.1/", { "x-pixelcheck-blocked": "private" }) });
    const err = (await inScope(() => gotoChecked(page, "http://10.0.0.1/")).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("refused http://10.0.0.1 (a private network address)");
    expect(err.message.split("\n")[1]).toBe("Detail: the guard answered 403 in its place.");
  });

  it.each([
    "net::ERR_TUNNEL_CONNECTION_FAILED",
    // Firefox: the guard answered 403, and closed a tunnel it had opened to look at it.
    "NS_ERROR_PROXY_FORBIDDEN",
    "NS_ERROR_NET_RESET",
  ])("explains a refused https document from the tunnel the guard refused: %s", async (failure) => {
    const { page, visited } = fakePage({
      blocks: [{ target: "10.0.0.1:443", cls: "private" }],
      hops: [{ url: "https://127.0.0.1:3000/go" }, { url: "https://10.0.0.1/", redirected: true, failure }],
      error: new Error(`page.goto: ${failure} at https://127.0.0.1:3000/go\nCall log:\n  - navigating`),
    });
    const err = (await inScope(() => gotoChecked(page, "https://127.0.0.1:3000/go")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect(err.message.split("\n")).toEqual([
      "Could not open https://127.0.0.1:3000/go: PixelCheck's network guard refused 10.0.0.1:443 " +
        "(a private network address), so there is no page to read. Retrying will not help.",
      `Detail: page.goto: ${failure} at https://127.0.0.1:3000/go`,
    ]);
    expect(visited.at(-1)).toBe("about:blank");
  });

  it.each<[string, Parameters<typeof fakePage>[0]]>([
    ["shows the half that arrived, as on Windows", { answer: response("http://127.0.0.1:3000/half") }],
    ["has the words of a connection closed without a page, as on Linux", { hops: [{ url: "http://127.0.0.1:3000/half" }], error: new Error("page.goto: Error receiving data: Connection reset by peer") }],
  ])("fails for a page whose site stopped in the middle of it, also when WebKit %s", async (_what, moves) => {
    const { page } = fakePage(moves, "webkit");
    const cut = new Set(["http://127.0.0.1:3000/half"]);
    const visit = (): Promise<unknown> =>
      inScope(() => {
        currentNetGuard()!.proxies.push({ wasCut: (url: string) => cut.delete(url), close: async () => undefined } as never);
        return gotoChecked(page, "http://127.0.0.1:3000/half");
      }).catch((e: unknown) => e);
    expect(((await visit()) as Error).message).toContain("The connection was lost in the middle of the page at http://127.0.0.1:3000/half");
    // Once: what the site answers the next time is another page.
    const again = await visit();
    expect(again instanceof Error ? again.message : "").not.toContain("in the middle of the page");
  });

  describe("in WebKit, which has other words for it on each system", () => {
    const refused = "The operation couldn’t be completed. (kCFErrorDomainCFNetwork error 310.)";
    const visit = async (moves: Parameters<typeof fakePage>[0]) => {
      const { page } = fakePage(moves, "webkit");
      return (await inScope(() => gotoChecked(page, "https://localhost:3000/go")).catch((e: unknown) => e)) as Error;
    };

    it("explains a refused https document from the guard's record alone", async () => {
      const err = await visit({
        blocks: [{ target: "10.0.0.1:443", cls: "private" }],
        hops: [{ url: "https://localhost:3000/go" }, { url: "https://10.0.0.1/", redirected: true, failure: refused }],
        error: new Error(`page.goto: ${refused}`),
      });
      expect(err).toBeInstanceOf(GuardRefusedPageError);
      expect(err.message).toContain("refused 10.0.0.1:443 (a private network address)");
    });

    it("does not blame the guard for a failure it has no record of", async () => {
      const failure = "A TLS error caused the secure connection to fail.";
      const err = await visit({
        blocks: [{ target: "10.0.0.1:443", cls: "private" }],
        hops: [{ url: "https://localhost:3000/go", failure }],
        error: new Error(`page.goto: ${failure}`),
      });
      expect(err.message).toBe(`page.goto: ${failure}`);
    });
  });

  it("keeps the port of a refused place whose host is long, cutting only the host", async () => {
    const host = `${"a".repeat(70)}.internal.example`;
    const { page } = fakePage({
      blocks: [{ target: `${host}:8443`, cls: "private" }],
      hops: [
        { url: "https://127.0.0.1:3000/go" },
        { url: `https://${host}:8443/`, redirected: true, failure: "net::ERR_TUNNEL_CONNECTION_FAILED" },
      ],
      error: new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://127.0.0.1:3000/go"),
    });
    const err = (await inScope(() => gotoChecked(page, "https://127.0.0.1:3000/go")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect(err.message).toContain(`refused ${"a".repeat(54)}…:8443 (a private network address)`);
  });

  it("ignores the guard's header from a site the guard did not refuse", async () => {
    const forged = response("http://127.0.0.1:3000/", { "x-pixelcheck-blocked": "metadata" });
    const { page, visited } = fakePage({ answer: forged });
    await expect(inScope(() => gotoChecked(page, "http://127.0.0.1:3000/"))).resolves.toBe(forged);
    expect(visited).toEqual(["http://127.0.0.1:3000/"]);
  });

  it("does not count a refusal recorded before this navigation", async () => {
    const { page } = fakePage({ answer: META_403 });
    const result = await inScope(async () => {
      currentNetGuard()?.blocked.push(META);
      return gotoChecked(page, "http://127.0.0.1:3000/go");
    });
    expect(result).toBe(META_403);
  });

  it("passes a failed navigation through unchanged when the guard refused nothing", async () => {
    const failure = new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://example.com/");
    const { page } = fakePage({ error: failure });
    await expect(inScope(() => gotoChecked(page, "https://example.com/"))).rejects.toBe(failure);
  });

  it("passes other failures through even when the guard refused something during them", async () => {
    const timeout = new Error("page.goto: Timeout 15000ms exceeded.");
    const { page } = fakePage({ blocks: [{ target: "10.0.0.9:443", cls: "private" }], error: timeout });
    await expect(inScope(() => gotoChecked(page, "https://example.com/"))).rejects.toBe(timeout);
  });

  it("is page.goto outside a guard scope, as from the command line", async () => {
    const { page, visited } = fakePage({ answer: META_403 });
    await expect(gotoChecked(page, "http://127.0.0.1:3000/go")).resolves.toBe(META_403);
    expect(visited).toEqual(["http://127.0.0.1:3000/go"]);
  });

  it("shortens a long refused host name", async () => {
    const host = `${"a".repeat(80)}.test`;
    const { page } = fakePage({
      blocks: [{ target: `http://${host}/x`, cls: "private", address: "10.0.0.2" }],
      answer: response(`http://${host}/x`, { "x-pixelcheck-blocked": "private" }),
    });
    const err = (await inScope(() => gotoChecked(page, `http://${host}/x`)).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain(`refused http://${"a".repeat(52)}… (a private network address)`);
  });
});

const TUNNEL_FAILED = "net::ERR_TUNNEL_CONNECTION_FAILED";
const GOTO_TUNNEL_FAILED = new Error(`page.goto: ${TUNNEL_FAILED} at https://127.0.0.1:3000/go`);

describe("gotoChecked: which refusal explains a failed navigation", () => {
  it("matches a refused tunnel to the navigation's own hops when the failure event has not arrived", async () => {
    const { page, visited } = fakePage({
      blocks: [{ target: "10.0.0.1:443", cls: "private" }],
      hops: [{ url: "https://127.0.0.1:3000/go" }, { url: "https://10.0.0.1/admin", redirected: true, pending: true }],
      error: GOTO_TUNNEL_FAILED,
    });
    const err = (await inScope(() => gotoChecked(page, "https://127.0.0.1:3000/go")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect(err.message).toContain("refused 10.0.0.1:443 (a private network address)");
    expect(visited.at(-1)).toBe("about:blank");
  });

  it("does not blame a broken https server on another request's refused tunnel", async () => {
    const broken = new Error("page.goto: net::ERR_SSL_PROTOCOL_ERROR at https://127.0.0.1:4443/");
    const { page, visited } = fakePage({
      blocks: [{ target: "10.0.0.9:443", cls: "private" }],
      hops: [{ url: "https://127.0.0.1:4443/", failure: "net::ERR_SSL_PROTOCOL_ERROR" }],
      error: broken,
    });
    await expect(inScope(() => gotoChecked(page, "https://127.0.0.1:4443/"))).rejects.toBe(broken);
    expect(visited).toEqual(["https://127.0.0.1:4443/"]);
  });

  it("does not blame it on a refused plain request either", async () => {
    const broken = new Error("page.goto: net::ERR_SSL_PROTOCOL_ERROR at https://127.0.0.1:4443/");
    const { page } = fakePage({
      blocks: [{ target: "http://10.0.0.9/poll", cls: "private" }],
      hops: [{ url: "https://127.0.0.1:4443/", failure: "net::ERR_SSL_PROTOCOL_ERROR" }],
      error: broken,
    });
    await expect(inScope(() => gotoChecked(page, "https://127.0.0.1:4443/"))).rejects.toBe(broken);
  });

  it("explains a timeout with the refused place the page went to meanwhile", async () => {
    const timeout = new Error("page.goto: Timeout 15000ms exceeded.");
    const { page } = fakePage({
      blocks: [META],
      hops: [{ url: "http://127.0.0.1:3000/go" }, { url: META.target, headers: { "x-pixelcheck-blocked": "metadata" } }],
      error: timeout,
    });
    const err = (await inScope(() => gotoChecked(page, "http://127.0.0.1:3000/go")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect(err.message.split("\n")[1]).toBe("Detail: the page sent the browser there, and the guard answered 403 in its place.");
  });
});

describe("throwIfGuardRefused: what the page does after it loaded", () => {
  const OK = response("http://127.0.0.1:3000/go");

  it("fails once the page sends the browser to the metadata endpoint, and leaves the page", async () => {
    const { page, visited, settle } = fakePage({
      answer: OK,
      afterLoad: { blocks: [META], hops: [{ url: META.target, headers: { "x-pixelcheck-blocked": "metadata" } }] },
    });
    const err = await inScope(async () => {
      await expect(gotoChecked(page, "http://127.0.0.1:3000/go")).resolves.toBe(OK);
      settle();
      return throwIfGuardRefused(page).catch((e: unknown) => e);
    });
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect((err as Error).message.split("\n")).toEqual([
      "Could not open http://127.0.0.1:3000/go: PixelCheck's network guard refused http://169.254.169.254 " +
        "(a cloud metadata endpoint), so there is no page to read. Retrying will not help.",
      "Detail: the page sent the browser there, and the guard answered 403 in its place.",
    ]);
    expect(visited).toEqual(["http://127.0.0.1:3000/go", "about:blank"]);
  });

  it("fails once the page sends the browser to an https address the guard refused", async () => {
    const { page, settle } = fakePage({
      answer: OK,
      afterLoad: {
        blocks: [{ target: "10.0.0.1:443", cls: "private" }],
        hops: [{ url: "https://10.0.0.1/admin", failure: TUNNEL_FAILED }],
      },
    });
    const err = (await inScope(async () => {
      await gotoChecked(page, "http://127.0.0.1:3000/go");
      settle();
      return throwIfGuardRefused(page).catch((e: unknown) => e);
    })) as Error;
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect(err.message).toContain("refused 10.0.0.1:443 (a private network address)");
    expect(err.message.split("\n")[1]).toBe(`Detail: the page sent the browser there, and the browser reported ${TUNNEL_FAILED}.`);
  });

  it("ignores a refused navigation inside a frame of the page", async () => {
    const { page, visited, settle } = fakePage({
      answer: OK,
      afterLoad: { blocks: [META], hops: [{ url: META.target, frame: CHILD, headers: { "x-pixelcheck-blocked": "metadata" } }] },
    });
    await inScope(async () => {
      await gotoChecked(page, "http://127.0.0.1:3000/go");
      settle();
      await expect(throwIfGuardRefused(page)).resolves.toBeUndefined();
    });
    expect(visited).toEqual(["http://127.0.0.1:3000/go"]);
  });

  it("ignores the guard's header on a page the guard has no record of refusing", async () => {
    const { page, settle } = fakePage({
      answer: OK,
      afterLoad: { hops: [{ url: "http://127.0.0.1:3000/next", headers: { "x-pixelcheck-blocked": "metadata" } }] },
    });
    await inScope(async () => {
      await gotoChecked(page, "http://127.0.0.1:3000/go");
      settle();
      await expect(throwIfGuardRefused(page)).resolves.toBeUndefined();
    });
  });

  it("does not blame a later page on a failed tunnel the guard has no record of", async () => {
    const { page, settle } = fakePage({
      answer: OK,
      afterLoad: {
        blocks: [{ target: "10.0.0.9:443", cls: "private" }],
        hops: [{ url: "https://10.0.0.1/admin", failure: TUNNEL_FAILED }],
      },
    });
    await inScope(async () => {
      await gotoChecked(page, "http://127.0.0.1:3000/go");
      settle();
      await expect(throwIfGuardRefused(page)).resolves.toBeUndefined();
    });
  });

  it("throws a refusal once, and a new navigation starts afresh", async () => {
    const { page, settle } = fakePage({
      answer: OK,
      afterLoad: { blocks: [META], hops: [{ url: META.target, headers: { "x-pixelcheck-blocked": "metadata" } }] },
    });
    await inScope(async () => {
      await gotoChecked(page, "http://127.0.0.1:3000/go");
      settle();
      await expect(throwIfGuardRefused(page)).rejects.toBeInstanceOf(GuardRefusedPageError);
      await expect(throwIfGuardRefused(page)).resolves.toBeUndefined();
      await gotoChecked(page, "http://127.0.0.1:3000/go");
      await expect(throwIfGuardRefused(page)).resolves.toBeUndefined();
    });
  });

  it("does nothing for a page gotoChecked did not open in a guard scope", async () => {
    const { page, visited } = fakePage({ answer: META_403 });
    await gotoChecked(page, "http://127.0.0.1:3000/go");
    await expect(throwIfGuardRefused(page)).resolves.toBeUndefined();
    expect(visited).toEqual(["http://127.0.0.1:3000/go"]);
  });
});
