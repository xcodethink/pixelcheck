/**
 * The unit-test setup replaces DNS (tests/setup-offline-dns.ts). Without it,
 * a test that resolves a name waits on the machine's resolver, and a slow
 * one times the test out.
 */
import { describe, it, expect } from "vitest";

import { resolveHost } from "../src/core/net-guard/judge.js";

describe("unit tests run without DNS", () => {
  it("fails every name at once, saying why", async () => {
    await expect(resolveHost("example.com")).rejects.toMatchObject({
      code: "ENOTFOUND",
      message: expect.stringContaining("unit tests do not use DNS"),
    });
  });
});
