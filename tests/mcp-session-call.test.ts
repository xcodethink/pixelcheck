/**
 * What `see` and `act` do with `session`: which browser they work in, what
 * they hand to it, and what the reply says about it. The primitives and the
 * registry are stand-ins; tests/integration/mcp-sessions.test.ts runs the
 * same calls with Chromium.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/core/primitives/see.js", async (original) => ({
  ...(await original<typeof import("../src/core/primitives/see.js")>()),
  see: vi.fn(),
}));
vi.mock("../src/core/primitives/act.js", async (original) => ({
  ...(await original<typeof import("../src/core/primitives/act.js")>()),
  act: vi.fn(),
}));
const registry = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("../src/core/session/index.js", async (original) => ({
  ...(await original<typeof import("../src/core/session/index.js")>()),
  browserSessions: () => registry,
}));

import { BrowserArgumentError } from "../src/core/browser/browser-name.js";
import { beginAudit } from "../src/core/caller-audit/brief.js";
import { sessionOf } from "../src/core/caller-audit/store.js";
import { runInCallScope } from "../src/core/call-scope.js";
import { evidenceOf, forgetEvidence } from "../src/core/evidence/record.js";
import { _forgetKnownSecretsForTests, neverShow } from "../src/core/known-secrets.js";
import { LocalPages } from "../src/core/net-guard/local-pages.js";
import { policyFromEnv } from "../src/core/net-guard/policy.js";
import { currentNetGuard, runWithNetGuard } from "../src/core/net-guard/scope.js";
import { act } from "../src/core/primitives/act.js";
import { see } from "../src/core/primitives/see.js";
import { SessionArgumentError, SessionError, type SessionUse } from "../src/core/session/index.js";
import { PersonaSchema } from "../src/core/types.js";
import { CALL_TIME_MARGIN_MS, callTimeLimit, CallTimeLimitError } from "../src/mcp/call-time-limit.js";
import { thrownToolError } from "../src/mcp/server.js";
import { actTool } from "../src/mcp/tools/act.js";
import { seeTool } from "../src/mcp/tools/see.js";
import { textOf } from "./helpers/reply-text.js";

const URL_A = "https://shop.example/";
const PERSONA = "vn-vietnamese-free-mobile";

const ok = { status: "ok", url_input: URL_A, url_final: URL_A, title: "", dom: null, console: null, screenshot: null, note: null };
const result = (extra: object = {}) => ({ schema_version: "3.0.0", persona_id: "p", artifacts_dir: "", cost_usd: 0, duration_ms: 1, ...ok, ...extra });

/** What the session a call gets is like. */
let lease: {
  page: { url: () => string };
  context: object;
  settings: Record<string, unknown>;
  notices: Array<{ code: string; text: string }>;
  checkAfterFailure: ReturnType<typeof vi.fn>;
  addClosingNotices: ReturnType<typeof vi.fn>;
};
/** How the registry was asked for it. */
const asked = (): SessionUse => registry.run.mock.calls[0]![0] as SessionUse;
const seen = () => vi.mocked(see).mock.calls[0]![0];
const acted = () => vi.mocked(act).mock.calls[0]![0];

beforeEach(() => {
  vi.mocked(see).mockReset().mockResolvedValue(result({ loaded_at: "" }) as never);
  vi.mocked(act).mockReset().mockResolvedValue(result({ steps: [], engine: "playwright", started_at: "", finished_at: "" }) as never);
  lease = {
    page: { url: () => "https://shop.example/cart?token=abc123secret" },
    context: {},
    settings: { locale: "en-US", timezone: "UTC", headless: true, viewport: { width: 1280, height: 800 } },
    notices: [],
    checkAfterFailure: vi.fn(async () => undefined),
    addClosingNotices: vi.fn(async () => undefined),
  };
  registry.run.mockReset().mockImplementation(async (_use: SessionUse, work: (l: typeof lease) => unknown) => work(lease));
});

describe("a call without a session", () => {
  it("opens its own browser, with what it did before", async () => {
    await seeTool.handler({ url: URL_A, headless: false, cache: true, viewport_width: 390, viewport_height: 844 });
    expect(registry.run).not.toHaveBeenCalled();
    expect(seen()).toMatchObject({ url: URL_A, headless: false, cache: true, viewport: { width: 390, height: 844 } });
    expect(seen().persona).toBeUndefined();
    expect(seen()._open).toBeUndefined();

    await actTool.handler({ url: URL_A, steps: [{ type: "act", instruction: "buy" }] });
    expect(acted()).toMatchObject({ url: URL_A, steps: [{ type: "act", instruction: "buy" }] });
    expect(acted()._open).toBeUndefined();
  });

  it("still needs a url, and one viewport side alone still changes nothing", async () => {
    await expect(seeTool.handler({})).rejects.toThrow("Invalid arguments: `url` is required (a string).");
    await expect(actTool.handler({ steps: [] })).rejects.toThrow("Invalid arguments: `url` is required (a string).");
    await seeTool.handler({ url: URL_A, viewport_width: 390 });
    expect(seen()).not.toHaveProperty("viewport");
  });

  it("takes a locale and a time zone, with a persona and without one", async () => {
    await seeTool.handler({ url: URL_A, locale: "pt-br", timezone: "America/Sao_Paulo" });
    expect(seen().persona).toEqual({ locale: "pt-BR", timezone: "America/Sao_Paulo" });
    await actTool.handler({ url: URL_A, steps: [], persona: PERSONA, timezone: "UTC" });
    expect(acted().persona).toMatchObject({ id: PERSONA, locale: "vi-VN", timezone: "UTC" });
    await expect(seeTool.handler({ url: URL_A, locale: "Portuguese!" })).rejects.toThrow("is not a language tag");
  });
});

describe("a call that names a browser", () => {
  it("works in that one, alone and in a session", async () => {
    await seeTool.handler({ url: URL_A, browser: "firefox" });
    expect(seen().browser).toBe("firefox");
    await actTool.handler({ url: URL_A, steps: [], browser: "firefox", session: "shop" });
    expect(asked().options).toEqual({ browser: "firefox" });
  });

  it("is told which one a session is in", async () => {
    lease.settings = { ...lease.settings, browser: "firefox" };
    await seeTool.handler({ session: "shop" });
    expect(asked().options).toEqual({});
    expect(seen().browser).toBe("firefox");
  });

  it("is refused for a name that is not one, before anything opens", async () => {
    for (const args of [{ browser: "safari" }, { browser: "Firefox", session: "shop" }]) {
      await expect(seeTool.handler({ url: URL_A, ...args })).rejects.toThrow("`browser` must be one of chromium, firefox");
    }
    expect(see).not.toHaveBeenCalled();
    expect(registry.run).not.toHaveBeenCalled();
  });

  describe("and names WebKit, which opens only local pages behind the network guard", () => {
    const inCall = <T>(work: () => Promise<T>): Promise<T> => runWithNetGuard(policyFromEnv(), work).result;

    it.each([{}, { session: "shop" }])("is refused for any other address, before anything opens: %j", async (args) => {
      for (const tool of [seeTool, actTool]) {
        const refused = inCall(() => tool.handler({ url: URL_A, steps: [], browser: "webkit", ...args }));
        await expect(refused).rejects.toThrow(BrowserArgumentError);
        await expect(refused).rejects.toThrow(/^WebKit opens only pages on localhost/);
      }
      expect(see).not.toHaveBeenCalled();
      expect(act).not.toHaveBeenCalled();
      expect(registry.run).not.toHaveBeenCalled();
    });

    it("works for a local one, and for a session that is open already", async () => {
      await inCall(() => seeTool.handler({ url: "http://localhost:3000/", browser: "webkit" }));
      expect(seen()).toMatchObject({ browser: "webkit", url: "http://localhost:3000/" });
      await inCall(() => seeTool.handler({ session: "shop", browser: "webkit" }));
      expect(asked().options).toEqual({ browser: "webkit" });
    });

    it("says which sites its page was kept from, in a browser of its own too", async () => {
      vi.mocked(see).mockImplementation(async () => {
        const scope = currentNetGuard()!;
        scope.sites = new LocalPages(scope.policy);
        scope.sites.refuse({ url: `${URL_A}ad?x=1`, newTab: true });
        return result({ loaded_at: "" }) as never;
      });
      const reply = await inCall(() => seeTool.handler({ url: "http://localhost:3000/", browser: "webkit" }));
      const said = textOf(reply.content.at(-1));
      expect(said).toContain("site_refused: A page tried to go to a site that WebKit does not open, and was stopped: https://shop.example, in a new tab. ");
      expect(said).not.toContain("x=1");
    });
  });

  it("is refused in an audit, which works in Chromium", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-call-"));
    vi.stubEnv("PIXELCHECK_HOME", home);
    try {
      const persona = PersonaSchema.parse({
        id: "us-desktop", display_name: "US desktop", country: "US", language: "en", locale: "en-US", timezone: "UTC",
        device_class: "desktop", viewport: { width: 1280, height: 800 }, payment_tier: "free", mental_model: "Wants the price first.", critical_concerns: ["price"],
      });
      const session = sessionOf(beginAudit({ tool: "audit_url", url: URL_A, persona }).id);
      await expect(seeTool.handler({ url: URL_A, session, browser: "firefox" })).rejects.toThrow("This session is an audit, and audits use Chromium. Leave out `browser`.");
      expect(registry.run).not.toHaveBeenCalled();
      await seeTool.handler({ url: URL_A, session, browser: "chromium" });
      expect(registry.run).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("a call in a session", () => {
  it("goes on with the open page when it gives no url", async () => {
    await seeTool.handler({ session: "shop", cache: true });
    expect(asked()).toMatchObject({ name: "shop", tool: "see", options: {}, needsPage: true });
    expect(asked().viewport).toBeUndefined();
    // The page chose this address; what is secret in it is not repeated.
    expect(seen().url).toMatch(/^https:\/\/shop\.example\/cart\?token=/);
    expect(seen().url).not.toContain("abc123secret");
    expect(seen()._open).toBeTypeOf("function");
    // What is cached was another browser's page.
    expect(seen().cache).toBe(false);
  });

  it("opens the url it gives, and says only the settings the call gave", async () => {
    await actTool.handler({
      session: "shop",
      url: URL_A,
      steps: [{ type: "note", goal: "?" }],
      headless: false,
      locale: "vi-vn",
      viewport_width: 390,
      viewport_height: 844,
    });
    expect(asked()).toMatchObject({ name: "shop", tool: "act", needsPage: false, viewport: { width: 390, height: 844 } });
    expect(asked().options).toEqual({ locale: "vi-VN", headless: false });
    expect(acted().url).toBe(URL_A);
    expect(acted()._open).toBeTypeOf("function");
  });

  it("gives the session its persona, and pages the speed of the session's persona unless told not to", async () => {
    await seeTool.handler({ session: "shop", url: URL_A, persona: PERSONA });
    expect(asked().options!.persona).toMatchObject({ id: PERSONA, locale: "vi-VN" });
    expect(asked().options!.persona!.networkProfile).toBeTruthy();

    lease.settings = { ...lease.settings, persona: PERSONA, networkProfile: "3g" };
    vi.mocked(see).mockClear();
    await seeTool.handler({ session: "shop" });
    expect(seen().persona).toEqual({ id: PERSONA, network_profile: "3g" });
    vi.mocked(see).mockClear();
    await seeTool.handler({ session: "shop", network_profile: "none" });
    expect(seen().persona).toEqual({ id: PERSONA });
  });

  it("does not open one with other settings than the call asked for", async () => {
    await expect(seeTool.handler({ session: "shop", url: URL_A, persona: "ghost" })).rejects.toThrow(
      /^Persona "ghost" was not found\. Known ids: /,
    );
    await expect(seeTool.handler({ session: "shop", url: URL_A, timezone: "Saigon" })).rejects.toThrow(SessionArgumentError);
    await expect(seeTool.handler({ session: 5, url: URL_A })).rejects.toThrow("`session` must be a string");
    expect(registry.run).not.toHaveBeenCalled();
  });

  it("checks the url it gives like any other call", async () => {
    await expect(seeTool.handler({ session: "shop", url: "http://169.254.169.254/" })).rejects.toThrow();
    await expect(actTool.handler({ session: "shop", steps: [{ type: "goto", url: "file:///etc/passwd" }] })).rejects.toThrow();
    await expect(seeTool.handler({ session: "shop", url: "" })).rejects.toThrow("`url` must not be empty");
    expect(registry.run).not.toHaveBeenCalled();
  });

  it("refuses natural-language steps before anything runs, and takes a note", async () => {
    const call = actTool.handler({ session: "shop", url: URL_A, steps: [{ type: "click", selector: "a" }, { type: "act", instruction: "buy" }] });
    await expect(call).rejects.toThrow(/^steps\[1\] \(type "act", a natural-language step\) does not work in a session: /);
    await expect(actTool.handler({ session: "shop", steps: [], engine: "stagehand" })).rejects.toThrow(/^engine "stagehand" does not work/);
    expect(registry.run).not.toHaveBeenCalled();
    await actTool.handler({ session: "shop", steps: [{ type: "note", goal: "?" }], engine: "playwright" });
    expect(act).toHaveBeenCalledOnce();
  });

  it("says after the result what became of the session", async () => {
    lease.notices = [{ code: "session_lost", text: "The browser was gone." }];
    vi.mocked(see).mockImplementationOnce(async () => {
      // The call itself can add to it.
      lease.notices.push({ code: "tab_limit", text: "Ten tabs." });
      return result({ loaded_at: "" }) as never;
    });
    const reply = await seeTool.handler({ session: "shop", url: URL_A });
    expect(reply.isError).toBeUndefined();
    expect(reply.content.map(textOf).slice(1)).toEqual(["session_lost: The browser was gone.", "tab_limit: Ten tabs."]);
  });

  it("looks at what is left after a failed call, and only then", async () => {
    await seeTool.handler({ session: "shop" });
    expect(lease.checkAfterFailure).not.toHaveBeenCalled();

    vi.mocked(see).mockResolvedValueOnce(result({ loaded_at: "", status: "error", error: "No element matches a." }) as never);
    const failed = await seeTool.handler({ session: "shop" });
    expect(lease.checkAfterFailure).toHaveBeenCalledOnce();
    expect(JSON.parse(textOf(failed.content[0]!))).toMatchObject({ error: "No element matches a." });

    lease.checkAfterFailure.mockResolvedValueOnce(new SessionError("session_lost", "The browser ended."));
    vi.mocked(see).mockResolvedValueOnce(result({ loaded_at: "", status: "error", error: "Target closed" }) as never);
    const lost = await seeTool.handler({ session: "shop" });
    expect(lost.isError).toBe(true);
    expect(textOf(lost.content[0]!)).toMatch(/^\{"error":"The browser ended\.","error_code":"session_lost",/);
  });
});

describe("a session that keeps its sign-ins", () => {
  const args = { session: "shop", profile: "shop-test", sites: ["Shop.Example", "*.login.example:8443"], url: URL_A };

  it("is opened with its profile and its sites, each in one spelling", async () => {
    await actTool.handler({ ...args, steps: [] });
    expect(asked().options).toEqual({ profile: "shop-test", sites: ["shop.example", "*.login.example:8443"] });
    registry.run.mockClear();
    await seeTool.handler({ session: "shop", sites: null, profile: null });
    expect(asked().options).toEqual({});
  });

  it("is refused before anything opens when its arguments cannot be used", async () => {
    for (const [changes, message] of [
      [{ session: undefined }, "`profile` and `sites` are settings of a browser that stays open: give it a name with `session` as well."],
      [{ session: undefined, profile: undefined }, "`profile` and `sites` are settings of a browser that stays open"],
      [{ profile: 7 }, "`profile` must be a string"],
      [{ sites: "shop.example" }, "`sites` must be a list of 1 to 20 sites"],
      [{ sites: ["https://shop.example"] }, '"https://shop.example" in `sites` is not a site.'],
      [{ url: "https://other.example/" }, "`url` is not on one of the `sites` this call gives (shop.example, *.login.example:8443). Add its site to them."],
    ] as const) {
      const call = seeTool.handler({ ...args, ...changes });
      await expect(call).rejects.toThrow(message);
      await expect(call).rejects.toBeInstanceOf(SessionArgumentError);
    }
    expect(registry.run).not.toHaveBeenCalled();
    expect(see).not.toHaveBeenCalled();
  });

  it("says at the end of each call what became of its sign-in, but not when its browser has gone", async () => {
    lease.addClosingNotices.mockImplementation(async () => void lease.notices.push({ code: "login_saved", text: "Saved." }));
    expect((await seeTool.handler(args)).content.map(textOf).slice(1)).toEqual(["login_saved: Saved."]);

    lease.notices = [];
    vi.mocked(see).mockResolvedValueOnce(result({ loaded_at: "", status: "error", error: "No element matches a." }) as never);
    expect((await seeTool.handler(args)).content.map(textOf).slice(1)).toEqual(["login_saved: Saved."]);

    lease.notices = [];
    lease.checkAfterFailure.mockResolvedValueOnce(new SessionError("session_lost", "The browser ended."));
    vi.mocked(see).mockResolvedValueOnce(result({ loaded_at: "", status: "error", error: "Target closed" }) as never);
    expect((await seeTool.handler(args)).content).toHaveLength(1);
  });
});

describe("a password of the user's store in a session", () => {
  const steps = [{ type: "fill_secret", selector: "#pw", secret: "shop" }];
  /** The page of the session has a field that was filled with one. */
  const holding = (marked: number) => ({ url: () => URL_A, frames: () => [{ locator: () => ({ count: async () => marked }) }] });

  it("can be typed only when the session keeps its sign-in and is held to its sites", async () => {
    await actTool.handler({ session: "shop", steps });
    expect(acted()._fillSecret).toBeUndefined();
    expect(acted().steps).toEqual([{ type: "fill_secret", selector: "#pw", secret: "shop", field: "password" }]);
    lease.settings = { ...lease.settings, sites: ["shop.example"] };
    await actTool.handler({ session: "shop", steps });
    expect(vi.mocked(act).mock.lastCall![0]._fillSecret).toBeUndefined();

    lease.settings = { ...lease.settings, profile: "shop-buyer" };
    await actTool.handler({ session: "shop", steps });
    expect(vi.mocked(act).mock.lastCall![0]._fillSecret).toBeTypeOf("function");
  });

  it("cannot be asked for with the selector a call waits for or cuts out", async () => {
    lease.page = holding(1);
    for (const args of [{ wait_for: 'input[value^="a"]' }, { zoom: { selector: '[value$="z"]' } }]) {
      await expect(seeTool.handler({ session: "shop", ...args })).rejects.toThrow(/cannot ask for the value of a field/);
    }
    expect(see).not.toHaveBeenCalled();
    await seeTool.handler({ session: "shop", wait_for: "#welcome" });
    lease.page = holding(0);
    await seeTool.handler({ session: "shop", wait_for: 'input[value^="a"]' });
    expect(see).toHaveBeenCalledTimes(2);
  });
});

it("a browser that cannot do what is asked is refused with the whole reason", () => {
  const long = `The persona's network speed can be imitated only in Chromium. ${"Pass another one. ".repeat(12)}`;
  const reply = thrownToolError("see", new BrowserArgumentError(long));
  expect(reply.isError).toBe(true);
  expect(textOf(reply.content[0]!)).toBe(`see failed: ${long}`);
});

describe("the evidence of a session", () => {
  const steps = [{ type: "fill", selector: "#password", value: "plain words 1" }];
  let context: EventEmitter;
  const listening = () => context.eventNames();

  beforeEach(() => {
    forgetEvidence();
    context = new EventEmitter();
    Object.assign(lease, { session: "shop", opened: true, context });
  });

  it("has every call, and nothing is listened to between two of them", async () => {
    vi.mocked(act).mockImplementationOnce(async (options) => {
      expect(listening()).toContain("request");
      // A field that could not be read counts as a secret one.
      options._typed!("plain words 1", undefined);
      return result({ steps: [{ type: "fill", status: "ok" }], url_final: `${URL_A}welcome`, dom: { headings: ["plain words 1"], summary: "" } }) as never;
    });
    await actTool.handler({ session: "shop", url: URL_A, steps });
    expect(listening()).toEqual([]);
    Object.assign(lease, { opened: false });
    await seeTool.handler({ session: "shop" });
    expect(listening()).toEqual([]);

    const evidence = evidenceOf("shop")!;
    expect(evidence.steps.map((s) => [s.id, s.tool])).toEqual([["s1", "act"], ["s2", "see"]]);
    expect(evidence.steps[0]!.asked).toEqual([URL_A]);
    // What was typed into a password field is known, to be taken out of the export.
    expect(evidence.mask()("Hello plain words 1")).not.toContain("plain words 1");
  });

  it("has no password of the user's store, wherever the page put it", async () => {
    neverShow("correct-horse");
    try {
      vi.mocked(see).mockResolvedValue(result({ loaded_at: "", title: "Hi correct-horse", url_final: `${URL_A}correct%2Dhorse`, dom: { headings: ["correct-horse"], summary: "" } }) as never);
      const reply = await seeTool.handler({ session: "shop" });
      expect(JSON.parse(textOf(reply.content[0]))).toMatchObject({ title: expect.stringContaining(">>>Hi [REDACTED]<<<"), url_final: `${URL_A}[REDACTED]` });
      expect(evidenceOf("shop")!.steps).toMatchObject([{ title: "Hi [REDACTED]", headings: ["[REDACTED]"] }]);
      expect(JSON.stringify(evidenceOf("shop")!.steps)).not.toContain("horse");
    } finally {
      _forgetKnownSecretsForTests();
    }
  });

  it("has no call that was cancelled or thrown out of, and none without a session", async () => {
    vi.mocked(see).mockRejectedValueOnce(new Error("broken"));
    await expect(seeTool.handler({ session: "shop", url: URL_A })).rejects.toThrow("broken");
    expect(listening()).toEqual([]);

    const cancel = new AbortController();
    vi.mocked(see).mockImplementationOnce(async () => {
      cancel.abort();
      return result({ loaded_at: "" }) as never;
    });
    await runInCallScope(cancel.signal, () => seeTool.handler({ session: "shop", url: URL_A }));
    expect(listening()).toEqual([]);
    await seeTool.handler({ url: URL_A });
    expect(evidenceOf("shop")!.steps).toEqual([]);
  });

  it("never makes a call fail", async () => {
    Object.assign(lease, { context: {} });
    const reply = await seeTool.handler({ session: "shop", url: URL_A });
    expect(reply.isError).toBeUndefined();
    expect(evidenceOf("shop")!.steps).toEqual([]);
  });
});

describe("a call a session refuses", () => {
  it("is answered with the code and the whole reason", () => {
    const reason = `${"Session a is busy. ".repeat(20)}\nUse another one.`;
    expect(thrownToolError("see", new SessionError("session_busy", reason))).toEqual({
      content: [{ type: "text", text: `see failed: session_busy: ${reason}` }],
      isError: true,
    });
    expect(textOf(thrownToolError("act", new SessionArgumentError(reason)).content[0]!)).toBe(`act failed: ${reason}`);
  });

  it("runs out of time with its session left open, after a wait for its turn as well", () => {
    const alone = callTimeLimit(seeTool, { url: URL_A })!;
    const inSession = callTimeLimit(seeTool, { session: "shop" })!;
    expect(alone.marginMs).toBe(CALL_TIME_MARGIN_MS);
    expect(inSession.totalMs - alone.totalMs).toBe(30_000);
    expect(new CallTimeLimitError(alone).message).toContain("so it was stopped and its browser closed.");
    const text = new CallTimeLimitError(inSession).message;
    expect(text).toContain("so it was stopped and its session left open. The step it was at may have taken effect: look at the page");
    expect(text).toContain("150 s to wait for the session, start its browser and read the page");
    expect(callTimeLimit({ name: "judge" }, { url: URL_A, session: "shop" })!.session).toBeUndefined();
  });
});
