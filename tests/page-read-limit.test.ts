/**
 * A read of a page that does not answer ends at its limit, with an error
 * that says why, instead of waiting forever: Playwright sets no limit on a
 * script run in the page.
 */
import { describe, expect, it } from "vitest";

import { PageNotAnsweringError, readTitle, withinReadLimit } from "../src/core/page-read-limit.js";

const never = <T>(): Promise<T> => new Promise<T>(() => {});

describe("withinReadLimit", () => {
  it("returns what the read returns", async () => {
    await expect(withinReadLimit(Promise.resolve(42), "reading it", 100)).resolves.toBe(42);
  });

  it("passes on the read's own failure", async () => {
    await expect(withinReadLimit(Promise.reject(new Error("closed")), "reading it", 100)).rejects.toThrow("closed");
  });

  it("ends a read the page never answers at the limit, saying why", async () => {
    const started = Date.now();
    const err = await withinReadLimit(never(), "reading its title", 150).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(err).toBeInstanceOf(PageNotAnsweringError);
    expect((err as Error).message).toBe(
      "The page did not answer within 0.15 s while reading its title: it is busy running a script, " +
        "or still navigating to an address that has not answered. Retry once the page has finished loading.",
    );
  });
});

describe("readTitle", () => {
  it("returns the title", async () => {
    await expect(readTitle({ title: async () => "Home" })).resolves.toBe("Home");
  });

  it("returns an empty title when it cannot be read", async () => {
    await expect(
      readTitle({ title: async () => Promise.reject(new Error("Execution context was destroyed")) }),
    ).resolves.toBe("");
  });

  it("does not take Playwright's word for a page on its way elsewhere for the page's title", async () => {
    for (const loading of ["Loading https://shop.example/callback?token=abc", "Loading http://127.0.0.1:3000/", "Loading about:blank"]) {
      await expect(readTitle({ title: async () => loading })).resolves.toBe("");
    }
    for (const own of ["Loading…", "Loading dock 4: open", "Loading", "Downloading https://shop.example/"]) {
      await expect(readTitle({ title: async () => own })).resolves.toBe(own);
    }
  });
});
