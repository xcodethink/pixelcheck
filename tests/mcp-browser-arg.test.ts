/**
 * `browser` belongs to `see` and `act`. Any other tool would open the page
 * in Chromium and report on that as if it were the browser asked for, so it
 * is not run at all.
 */
import { describe, expect, it, vi } from "vitest";

import { ALL_TOOLS, makeCallToolHandler } from "../src/mcp/server.js";

const PAGE = { url: "http://localhost:3000/" };

async function call(name: string, args: Record<string, unknown>) {
  const tool = ALL_TOOLS.find((t) => t.name === name)!;
  const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "{}" }] }));
  const handle = makeCallToolHandler(
    { get: () => ({ ...tool, handler }) },
    () => undefined,
    () => null,
    () => null,
  );
  const reply = (await handle({ method: "tools/call", params: { name, arguments: args } }, {
    signal: new AbortController().signal,
    requestId: 1,
    sendNotification: async () => {},
    sendRequest: async () => ({}) as never,
  } as never)) as { isError?: boolean; content: Array<{ text: string }> };
  return { ran: handler.mock.calls.length > 0, isError: reply.isError === true, text: reply.content.map((c) => c.text).join("\n") };
}

const OPENS_PAGES = ["judge", "extract", "diagnose", "audit_url", "explore_url"];

describe("tools that work only in Chromium", () => {
  it.each(OPENS_PAGES)("%s is not run in another browser", async (name) => {
    const reply = await call(name, { ...PAGE, browser: "firefox" });
    expect(reply).toMatchObject({ ran: false, isError: true });
    expect(reply.text).toMatch(new RegExp(`^${name} was not run: .*Chromium.*see and act`));
  });

  it("holds for one page of a compare too", async () => {
    expect(await call("compare", { a: PAGE, b: { ...PAGE, browser: "firefox" } })).toMatchObject({ ran: false, isError: true });
    expect((await call("compare", { a: PAGE, b: PAGE })).ran).toBe(true);
  });

  it("are run when none is named, or Chromium", async () => {
    for (const args of [{}, { browser: "chromium" }, { browser: null }]) {
      expect((await call("judge", { ...PAGE, ...args })).ran).toBe(true);
    }
  });
});

describe("see and act", () => {
  it.each(["see", "act"])("%s takes it, and says which there are", async (name) => {
    const tool = ALL_TOOLS.find((t) => t.name === name)!;
    const { browser } = (tool.inputSchema as { properties: Record<string, { enum?: string[]; description?: string }> }).properties;
    expect(browser!.enum).toEqual(["chromium", "firefox", "webkit"]);
    for (const other of ["firefox", "webkit"]) expect((await call(name, { ...PAGE, steps: [], browser: other })).ran).toBe(true);
  });
});
