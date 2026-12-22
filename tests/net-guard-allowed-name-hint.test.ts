/**
 * A hint that suggests a PIXELCHECK_ALLOW_HOSTS entry for a name says what
 * such an entry allows: the name at any private address it resolves to,
 * now or later. Before, the hint said the entry "allows only this host",
 * which is true of an address but not of a name: whoever controls the
 * name's DNS can point it at another machine on the network, and a page
 * can choose the name.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { blockedNotice } from "../src/core/net-guard/scope.js";
import { assertSafeUrlResolved, UnsafeUrlError } from "../src/core/url-guard.js";

const FOLLOWS_DNS =
  "An entry for a name allows it at any private address the name resolves to, now or later, so add one only for a name you control.";

beforeEach(() => {
  _setResolverForTests(async (host) => {
    if (host === "lan.test") return ["10.0.0.7"];
    if (host === "lvh.test") return ["127.0.0.1"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
});
afterEach(() => {
  _setResolverForTests(null);
  vi.unstubAllEnvs();
});

async function refusal(url: string): Promise<Error> {
  const err = (await assertSafeUrlResolved(url).catch((e: unknown) => e)) as Error;
  expect(err).toBeInstanceOf(UnsafeUrlError);
  return err;
}

describe("the URL check's hint", () => {
  it("says an entry for a name that resolved to a private address follows the name's DNS", async () => {
    const err = await refusal("http://lan.test/");
    expect(err.message).toContain(`PIXELCHECK_ALLOW_HOSTS=lan.test allows only this name. ${FOLLOWS_DNS}`);
    expect(err.message).not.toContain("allows only this host");
  });

  it("says the same when it suggests an entry for a name that resolved to this machine", async () => {
    expect((await refusal("https://lvh.test:3001/")).message).toContain(
      `To open it by this name, set PIXELCHECK_ALLOW_HOSTS=lvh.test:3001 in the PixelCheck MCP server's environment and restart it. ${FOLLOWS_DNS}`,
    );
    expect((await refusal("http://lvh.test:3001/")).message).toContain(FOLLOWS_DNS);
  });

  it("does not say it for an address", async () => {
    expect((await refusal("http://10.0.0.7/")).message).not.toContain(FOLLOWS_DNS);
  });
});

describe("the notice for requests the page made", () => {
  it("says it alongside the advice for private hosts", () => {
    const text = blockedNotice([{ target: "http://lan.test/", cls: "private", address: "10.0.0.7" }])!;
    expect(text).toContain(`cloud metadata endpoints stay blocked. ${FOLLOWS_DNS}`);
  });

  it("does not say it when there is no private-host advice", () => {
    expect(blockedNotice([{ target: "http://localhost:3000/", cls: "loopback" }])!).not.toContain(FOLLOWS_DNS);
  });
});
