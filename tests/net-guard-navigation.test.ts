/**
 * gotoChecked: a document the network guard refused fails the navigation.
 *
 * The guard records what it refuses in the call's scope; these tests stand
 * in for it by recording into the scope from a fake page's goto, the way
 * the guard's proxy does before it answers. The real browser and proxy are
 * covered in tests/integration/playwright/guard-refused-page.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

import { gotoChecked, GuardRefusedPageError } from "../src/core/net-guard/navigation.js";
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

/** A page whose goto records `blocks` in the current guard scope, then answers or throws. */
function fakePage(outcome: { blocks?: BlockedRequest[]; answer?: FakeResponse | null; error?: Error }) {
  const visited: string[] = [];
  const goto = vi.fn(async (url: string) => {
    visited.push(url);
    if (url === "about:blank") return null;
    for (const b of outcome.blocks ?? []) currentNetGuard()?.blocked.push(b);
    if (outcome.error) throw outcome.error;
    return outcome.answer ?? null;
  });
  return { page: { goto } as never, visited };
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

  it("explains a refused https document from the tunnel the guard refused", async () => {
    const { page, visited } = fakePage({
      blocks: [{ target: "10.0.0.1:443", cls: "private" }],
      error: new Error("page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://127.0.0.1:3000/go\nCall log:\n  - navigating"),
    });
    const err = (await inScope(() => gotoChecked(page, "https://127.0.0.1:3000/go")).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(GuardRefusedPageError);
    expect(err.message.split("\n")).toEqual([
      "Could not open https://127.0.0.1:3000/go: PixelCheck's network guard refused 10.0.0.1:443 " +
        "(a private network address), so there is no page to read. Retrying will not help.",
      "Detail: page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://127.0.0.1:3000/go",
    ]);
    expect(visited.at(-1)).toBe("about:blank");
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
