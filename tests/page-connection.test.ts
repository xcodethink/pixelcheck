/** The connection to a page through the browser's developer protocol: one for all, as long as the page. */
import type { CDPSession, Page } from "playwright";
import { describe, expect, it } from "vitest";

import { connectionTo } from "../src/core/page-connection.js";

/** A page that says how many connections it was asked for, and can end them. */
function fakePage() {
  const opened: Array<{ end: () => void }> = [];
  const next: { fails?: boolean } = {};
  const context = {
    newCDPSession: async (): Promise<CDPSession> => {
      if (next.fails) throw new Error("CDP session is only available in Chromium");
      const connection = { end: (): void => undefined, once: (_event: "close", then: () => void) => void (connection.end = then) };
      opened.push(connection);
      return connection as unknown as CDPSession;
    },
  };
  return { page: { context: () => context } as unknown as Page, opened, next };
}

describe("the connection to a page", () => {
  it("is one for all, also for those that ask at the same time", async () => {
    const { page, opened } = fakePage();
    const [a, b] = await Promise.all([connectionTo(page), connectionTo(page)]);
    expect(b).toBe(a);
    expect(await connectionTo(page)).toBe(a);
    expect(opened).toHaveLength(1);
  });

  it("is another one after it has ended", async () => {
    const { page, opened } = fakePage();
    const first = await connectionTo(page);
    opened[0]!.end();
    expect(await connectionTo(page)).not.toBe(first);
  });

  it("is tried again after it could not be had", async () => {
    const { page, next } = fakePage();
    next.fails = true;
    await expect(connectionTo(page)).rejects.toThrow("only available in Chromium");
    next.fails = false;
    await expect(connectionTo(page)).resolves.toBeDefined();
  });
});
