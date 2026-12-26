/** The `session` tool: what it lists, what it closes, and when that is an error. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const registry = vi.hoisted(() => ({ list: vi.fn(), close: vi.fn(), forget: vi.fn() }));
const savedProfiles = vi.hoisted(() => vi.fn());
vi.mock("../src/core/session/index.js", async (original) => ({
  ...(await original<typeof import("../src/core/session/index.js")>()),
  browserSessions: () => registry,
  savedProfiles,
}));

import { evidenceFor, forgetEvidence } from "../src/core/evidence/record.js";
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
    return had ? [] : undefined;
  });
  registry.forget.mockReset().mockResolvedValue(true);
  savedProfiles.mockReset().mockReturnValue(["mail-test", "shop-test"]);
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

  it("names the browser of one that is not in Chromium", async () => {
    open = [{ ...SHOP, browser: "firefox" } as typeof SHOP, MAIL];
    const { sessions } = await call({ action: "list" });
    expect(sessions[0]!.browser).toBe("firefox");
    expect(sessions[1]).not.toHaveProperty("browser");
  });

  it("gives one session when it is named, and none when there is none", async () => {
    expect((await call({ action: "list", session: "mail" })).sessions.map((s) => s.name)).toEqual(["mail"]);
    expect((await call({ action: "list", session: "nope" })).sessions).toEqual([]);
    open = [];
    expect(await call({ action: "list" })).toMatchObject({ sessions: [], isError: false });
  });
});

describe("the sign-ins of the sessions", () => {
  it("are listed: which profile and sites each has, and how long until it is saved", async () => {
    open = [{ ...SHOP, profile: "shop-test", sites: ["shop.example"], notSavedMs: 11_200 } as typeof SHOP, MAIL];
    const { sessions, saved_profiles } = await call({ action: "list" });
    expect(sessions[0]).toMatchObject({ profile: "shop-test", sites: ["shop.example"], saved_in_seconds: 12 });
    expect(Object.keys(sessions[1]!)).toEqual(["name", "url", "tabs", "headless", "busy_with"]);
    expect(saved_profiles).toEqual(["mail-test", "shop-test"]);
  });

  it("are deleted by forget, which says what is left", async () => {
    savedProfiles.mockReturnValue(["mail-test"]);
    expect(await call({ action: "forget", profile: "shop-test" })).toMatchObject({
      forgotten: "shop-test",
      saved_profiles: ["mail-test"],
      sessions: [{ name: "shop" }, { name: "mail" }],
      isError: false,
    });
    expect(registry.forget.mock.calls).toEqual([["shop-test"]]);
  });

  it("are not deleted without a name, or under a name there is not", async () => {
    await expect(sessionTool.handler({ action: "forget", session: "shop" })).rejects.toThrow("forget needs `profile`");
    expect(registry.forget).not.toHaveBeenCalled();
    registry.forget.mockResolvedValue(false);
    await expect(sessionTool.handler({ action: "forget", profile: "shop" })).rejects.toThrow(
      "There is no saved profile shop. The saved profiles are: mail-test, shop-test.",
    );
    savedProfiles.mockReturnValue([]);
    await expect(sessionTool.handler({ action: "forget", profile: "shop" })).rejects.toThrow("There is no saved profile shop. No profile is saved.");
  });

  it("are not touched, and no session is closed, when another action names a profile", async () => {
    for (const action of ["close", "list"]) {
      await expect(sessionTool.handler({ action, profile: "shop-test" })).rejects.toThrow("`profile` is only for forget");
    }
    expect(registry.close).not.toHaveBeenCalled();
    expect(registry.forget).not.toHaveBeenCalled();
  });

  it("may be lost when a browser had to be killed as it closed: the reply of close says so", async () => {
    registry.close.mockResolvedValue([{ code: "login_not_saved", text: "Killed." }]);
    const reply = await sessionTool.handler({ action: "close", session: "shop" });
    expect(reply.isError).toBeUndefined();
    expect(textOf(reply.content[1])).toBe("login_not_saved: Killed.");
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

describe("session export", () => {
  let home: string;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "session-export-")));
    vi.stubEnv("PIXELCHECK_HOME", home);
    forgetEvidence();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });

  /** Something is recorded of a session that is not open any more. */
  function recorded(session: string): void {
    evidenceFor({ session, opened: true, notices: [], settings: {} as never }).add(
      { tool: "see", url: "https://shop.example/" },
      { status: "ok", url_final: "https://shop.example/", title: "Shop", duration_ms: 1, console: null, screenshot: null, dom: null },
      { documents: [], links: [], requests: [], signInForm: false },
    );
  }

  it("writes what is recorded of a session, open or closed, and says how to use it and to look before sharing", async () => {
    recorded("shop-before");
    const reply = await sessionTool.handler({ action: "export", session: "shop-before" });
    const { exported, closed } = SessionResultSchema.strict().parse(JSON.parse(textOf(reply.content[0]!)));
    expect(closed).toBeUndefined();
    expect(exported).toMatchObject({ session: "shop-before", steps: 1, pages: { checked: 0, seen: 0, tried: 1, found: 0 }, screenshots: 0, network_calls: 0 });
    expect(path.dirname(exported!.folder)).toBe(path.join(home, "exports"));
    expect(fs.existsSync(path.join(exported!.folder, "evidence.md"))).toBe(true);
    expect(textOf(reply.content[1])).toMatch(/document-template\.md.*personal data.*before you pass it on/s);
    expect(registry.close).not.toHaveBeenCalled();
  });

  it("needs a session it knows, and a place it can write to", async () => {
    await expect(sessionTool.handler({ action: "export" })).rejects.toThrow("export needs `session`");
    await expect(sessionTool.handler({ action: "export", session: "shop" })).rejects.toThrow("Nothing is recorded of a session shop since this server was started. see and act record");
    recorded("mail");
    await expect(sessionTool.handler({ action: "export", session: "shop" })).rejects.toThrow("Recorded are: mail.");
    await expect(sessionTool.handler({ action: "export", session: "mail", folder: "../out" })).rejects.toThrow('"../out" cannot be used for the export');
  });

  it("is the only action with a folder", async () => {
    for (const action of ["list", "close"]) {
      await expect(sessionTool.handler({ action, folder: "docs/walk" })).rejects.toThrow("`folder` is only for export");
    }
    await expect(sessionTool.handler({ action: "export", session: "shop", profile: "p" })).rejects.toThrow("`profile` is only for forget");
    expect(registry.close).not.toHaveBeenCalled();
  });
});

it("session refuses arguments it does not have, instead of closing something else", () => {
  expect(argRefusal(sessionTool, { action: "close", name: "shop" })).toContain("`name` is not a parameter of session");
  expect(argRefusal(sessionTool, {})).toContain("`action`");
  expect(argRefusal(sessionTool, { action: "stop" })).toContain("`action` must be one of");
  expect(argRefusal(sessionTool, { action: "list" })).toBeNull();
});
