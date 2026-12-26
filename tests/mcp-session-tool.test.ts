/** The `session` tool: what it lists, what it closes, and when that is an error. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const registry = vi.hoisted(() => ({ list: vi.fn(), close: vi.fn() }));
vi.mock("../src/core/session/index.js", async (original) => ({
  ...(await original<typeof import("../src/core/session/index.js")>()),
  browserSessions: () => registry,
}));

import { SessionResultSchema } from "../src/core/result-schema.js";
import { SessionError } from "../src/core/session/index.js";
import { argRefusal } from "../src/mcp/arg-check.js";
import { sessionTool } from "../src/mcp/tools/session.js";
import { textOf } from "./helpers/reply-text.js";

const SHOP = { name: "shop", url: "https://shop.example/cart?token=abc123secret", tabs: 2, headless: true, unusedMs: 61_400 };
const MAIL = { name: "mail", url: "about:blank", tabs: 1, headless: false, busyWith: "act", unusedMs: 99 };

let open: Array<typeof SHOP | typeof MAIL>;
beforeEach(() => {
  open = [SHOP, MAIL];
  registry.list.mockReset().mockImplementation(() => open);
  registry.close.mockReset().mockImplementation(async (name: string) => {
    const had = open.some((s) => s.name === name);
    open = open.filter((s) => s.name !== name);
    return had;
  });
});

async function call(args: Record<string, unknown>) {
  const reply = await sessionTool.handler(args);
  const body = SessionResultSchema.strict().parse(JSON.parse(textOf(reply.content[0]!)));
  return { ...body, isError: reply.isError ?? false };
}

describe("session list", () => {
  it("gives each session's page, tabs and how long it was unused, or who uses it", async () => {
    const { sessions, isError, closed } = await call({ action: "list" });
    expect(isError).toBe(false);
    expect(closed).toBeUndefined();
    expect(sessions).toEqual([
      { name: "shop", url: expect.any(String), tabs: 2, headless: true, unused_seconds: 61 },
      { name: "mail", url: null, tabs: 1, headless: false, busy_with: "act" },
    ]);
    // Written by the page: fenced, and without what is secret in it.
    expect(sessions[0]!.url).toMatch(/^<<<UNTRUSTED:[0-9a-f]{8} from https:\/\/shop\.example>>>https:\/\/shop\.example\/cart\?/);
    expect(sessions[0]!.url).not.toContain("abc123secret");
  });

  it("gives one session when it is named, and none when there is none", async () => {
    expect((await call({ action: "list", session: "mail" })).sessions.map((s) => s.name)).toEqual(["mail"]);
    expect((await call({ action: "list", session: "nope" })).sessions).toEqual([]);
    open = [];
    expect(await call({ action: "list" })).toMatchObject({ sessions: [], isError: false });
  });
});

describe("session close", () => {
  it("closes the one it names and says what is left", async () => {
    expect(await call({ action: "close", session: "shop" })).toMatchObject({
      closed: ["shop"],
      sessions: [{ name: "mail" }],
      isError: false,
    });
    expect(registry.close.mock.calls).toEqual([["shop"]]);
  });

  it("closes all when it names none", async () => {
    const reply = await call({ action: "close" });
    expect([...reply.closed!].sort()).toEqual(["mail", "shop"]);
    expect(reply.sessions).toEqual([]);
  });

  it("says that there is none by the name, which is no error: there is nothing left to close", async () => {
    const reply = await call({ action: "close", session: "shopp" });
    expect(reply).toMatchObject({ closed: [], isError: false });
    expect(reply.not_closed).toEqual([{ name: "shopp", error: "No session of this server has that name." }]);
    // The names there are, for one that was misspelt.
    expect(reply.sessions.map((s) => s.name)).toEqual(["shop", "mail"]);
  });

  it("is an error when a session stays open, and still closes the others", async () => {
    const close = registry.close.getMockImplementation()!;
    registry.close.mockImplementation(async (name: string) => {
      if (name === "mail") throw new SessionError("session_busy", "Session mail is busy.");
      return close(name);
    });
    expect(await call({ action: "close" })).toMatchObject({
      closed: ["shop"],
      not_closed: [{ name: "mail", error: "Session mail is busy.", error_code: "session_busy" }],
      sessions: [{ name: "mail" }],
      isError: true,
    });
  });
});

it("session refuses arguments it does not have, instead of closing something else", () => {
  expect(argRefusal(sessionTool, { action: "close", name: "shop" })).toContain("`name` is not a parameter of session");
  expect(argRefusal(sessionTool, {})).toContain("`action`");
  expect(argRefusal(sessionTool, { action: "stop" })).toContain("`action` must be one of");
  expect(argRefusal(sessionTool, { action: "list" })).toBeNull();
});
