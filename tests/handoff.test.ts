/**
 * A session's browser in a person's hands, without a browser: who is kept
 * from using it meanwhile, how it ends, and what is told afterwards.
 * tests/integration/handoff.test.ts does it with Chromium and the server.
 */
import { getEventListeners } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PageSigns } from "../src/core/block-page.js";
import { CallCancelledError } from "../src/core/call-scope.js";
import { LocalPages } from "../src/core/net-guard/local-pages.js";
import { policyFromEnv } from "../src/core/net-guard/policy.js";
import { currentNetGuard } from "../src/core/net-guard/scope.js";
import { DONE_TAB, Handoff, HANDOFF_TIMES } from "../src/core/session/handoff.js";
import type { SessionLease } from "../src/core/session/index.js";
import { SessionRecords, type SessionRecord } from "../src/core/session/records.js";
import { BrowserSessionRegistry, type RegistryDeps } from "../src/core/session/registry.js";
import { Tabs } from "../src/core/tabs.js";
import { FakeBrowser, FakeContext, type FakePage, tick } from "./helpers/fake-session-browser.js";

let home: string;
let launched: FakeBrowser[];
const registries: BrowserSessionRegistry[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-"));
  launched = [];
});

afterEach(async () => {
  await Promise.all(registries.splice(0).map((r) => r.stop(0)));
  fs.rmSync(home, { recursive: true, force: true });
});

/** Short enough for a test. A wait is over at once. */
const SHORT = { limitMs: 60_000, waitMs: 10, pollMs: 5 };

function registry(changes: Partial<RegistryDeps> = {}): BrowserSessionRegistry {
  const r = new BrowserSessionRegistry({
    launch: async (opts) => {
      const browser = new FakeBrowser(opts);
      launched.push(browser);
      return browser;
    },
    records: new SessionRecords(path.join(home, "run")),
    policy: policyFromEnv,
    profileDir: (p) => path.join(home, "profiles", p),
    maxSessions: 3,
    maxOnMachine: 6,
    idleMs: 60_000,
    turnWaitMs: 30_000,
    handoff: SHORT,
    whyNoWindow: () => undefined,
    ...changes,
  });
  registries.push(r);
  return r;
}

const AT = "http://shop.example/login";
const WINDOW = { headless: false };
const SAVED = { profile: "work", sites: ["shop.example"] };
const visit = async (lease: SessionLease): Promise<SessionLease> => {
  await lease.page.goto(AT);
  return lease;
};
const nothing = async (lease: SessionLease): Promise<SessionLease> => lease;

/** A session with a page, given to a person. */
async function given(r: BrowserSessionRegistry, options: object = WINDOW): Promise<{ page: FakePage; done: FakePage }> {
  await r.run({ name: "shop", tool: "act", options }, visit);
  await r.handOver("shop");
  return tabs();
}

/** The tab the person has in front, and the one with the button. */
function tabs(): { page: FakePage; done: FakePage } {
  const { fake } = launched.at(-1)!;
  return { page: fake.front!, done: fake.pages().find((p) => p.html.includes(`<title>${DONE_TAB}</title>`))! };
}

const record = (): SessionRecord => {
  const dir = path.join(home, "run");
  return JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith(".json"))!), "utf-8")) as SessionRecord;
};
const signs = (of: Partial<PageSigns>): PageSigns => ({
  status: 200,
  text: "",
  textLength: 40,
  captcha: false,
  captchaField: false,
  checkScript: false,
  form: false,
  somethingVisible: true,
  scripts: 1,
  ...of,
});
const CAPTCHA = signs({ captcha: true, status: 403 });

describe("while a person has the browser", () => {
  it("every call to the session is refused, and does nothing: also one that was waiting, a close, and a second handoff", async () => {
    const r = registry();
    const ran = vi.fn();
    await r.run({ name: "shop", tool: "act", options: WINDOW }, visit);
    const { fake } = launched[0]!;
    const newPage = fake.newPage.bind(fake);
    let open!: () => void;
    const asked = new Promise<void>((begun) => {
      fake.newPage = async () => {
        begun();
        await new Promise<void>((go) => (open = go));
        return newPage();
      };
    });
    const handing = r.handOver("shop");
    await asked;
    // These wait for the turn the handoff has.
    const early = [r.run({ name: "shop", tool: "see" }, async () => ran()), r.close("shop")];
    const refused = Promise.all(early.map((call) => expect(call).rejects.toMatchObject({ code: "handed_over" })));
    await tick();
    open();
    await handing;
    await refused;
    const late = [r.run({ name: "shop", tool: "act", options: WINDOW }, async () => ran()), r.close("shop"), r.handOver("shop")];
    for (const call of late) {
      await expect(call).rejects.toMatchObject({ code: "handed_over" });
      await expect(call).rejects.toThrow(/^A person has the browser of session shop, so this (act|session|handoff) call did nothing\. .*wait_for_human/);
    }
    expect(ran).not.toHaveBeenCalled();
    expect(launched).toHaveLength(1);
    expect(launched[0]!.closedWith).toBeUndefined();

    await tabs().done.close();
    await vi.waitFor(async () => expect(await r.waitForPerson("shop")).toMatchObject({ status: "done" }));
    await r.run({ name: "shop", tool: "see", needsPage: true }, async (lease) => expect(lease.page.url()).toBe(AT));
  });

  it("another session can be used", async () => {
    const r = registry();
    await given(r);
    await r.run({ name: "other", tool: "see" }, nothing);
    expect(launched).toHaveLength(2);
  });

  it("it is not closed for being unused; after that it is again", async () => {
    const r = registry({ idleMs: 40 });
    const { done } = await given(r);
    await tick(120);
    expect(launched[0]!.closedWith).toBeUndefined();
    expect(record()).toMatchObject({ busy: true });
    await done.close();
    await vi.waitFor(() => expect(launched[0]!.closedWith).toBeDefined());
  });

  it("another process does not close it to make room; after that it may", async () => {
    const { done } = await given(registry());
    expect(record()).toMatchObject({ busy: true });
    await done.close();
    await vi.waitFor(() => expect(record()).toMatchObject({ busy: false }));
  });

  it("neither the list nor the error of a full server says where it is", async () => {
    const r = registry({ maxSessions: 1 });
    const { page } = await given(r);
    await page.goto("https://bank.example/transfer");
    expect(r.list()).toEqual([
      { name: "shop", tabs: 1, headless: false, busyWith: "a person", unusedMs: expect.any(Number) },
    ]);
    const full = r.run({ name: "other", tool: "see" }, nothing);
    await expect(full).rejects.toThrow("- shop: in use by a person\n");
    await expect(full).rejects.not.toThrow("bank.example");
    // Nor that there is nothing there now.
    await page.goto("about:blank");
    await expect(r.handOver("shop")).rejects.toMatchObject({ code: "handed_over" });
  });

  it("they see the page, and a tab of PixelCheck's own that says what to do and which sites open", async () => {
    const r = registry();
    const { page, done } = await given(r, { ...WINDOW, sites: ["shop.example", "*.login.example"] });
    expect(page.url()).toBe(AT);
    expect(done.url()).toBe("about:blank");
    for (const text of [">Done</button>", "shop.example, *.login.example", "After 60 s", "writes down nothing you type or visit"]) {
      expect(done.html).toContain(text);
    }
  });

  it("dialogs wait for them, and one that is left open is dismissed when they are done", async () => {
    const r = registry();
    const { done } = await given(r);
    const { fake } = launched[0]!;
    expect(fake.listenerCount("dialog")).toBe(1);
    const dismiss = vi.fn(async () => undefined);
    fake.emit("dialog", { dismiss });
    await tick();
    expect(dismiss).not.toHaveBeenCalled();
    await done.close();
    await r.waitForPerson("shop");
    await vi.waitFor(() => expect(dismiss).toHaveBeenCalledOnce());
    expect(fake.listenerCount("dialog")).toBe(0);
  });
});

describe("a handoff ends", () => {
  it("when the person closes the tab with the button, for each call that waits", async () => {
    const r = registry({ handoff: { ...SHORT, waitMs: 5_000 } });
    const { done } = await given(r);
    const waiting = [r.waitForPerson("shop"), r.waitForPerson("shop")];
    await tick();
    await done.close();
    for (const wait of waiting) {
      expect(await wait).toEqual({ status: "done", text: "The person is done, and the browser is yours again. Look at the page with see before you go on." });
    }
  });

  it("when the page that stood in the way is gone, and not while the next one is on its way", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act", options: WINDOW }, visit);
    const page = launched[0]!.fake.pages()[0]!;
    page.signs = CAPTCHA;
    expect((await r.handOver("shop")).state).toMatchObject({ status: "with_person", onBlockPage: true });
    expect(tabs().done.html).toContain("getting past the page that is in the way");
    await tick(40);
    page.signs = signs({ textLength: 0, somethingVisible: false });
    await tick(40);
    page.signs = undefined;
    await tick(40);
    expect(await r.waitForPerson("shop")).toMatchObject({ status: "with_person" });
    // A CAPTCHA that is only being drawn again is not gone.
    let looks = 0;
    page.evaluate = async () => (++looks % 2 ? signs({}) : CAPTCHA);
    await vi.waitFor(() => expect(looks).toBeGreaterThan(6));
    expect(await r.waitForPerson("shop")).toMatchObject({ status: "with_person" });
    page.evaluate = async () => signs({});
    await vi.waitFor(async () => expect(await r.waitForPerson("shop")).toMatchObject({ status: "block_page_gone" }));
    // Its own tab goes with it.
    expect(launched[0]!.fake.pages()).toEqual([page]);
  });

  it("only when they say so, on a page that did not stand in the way: a form with a CAPTCHA does not", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act", options: WINDOW }, visit);
    const page = launched[0]!.fake.pages()[0]!;
    page.signs = { ...CAPTCHA, form: true };
    expect((await r.handOver("shop")).state).toMatchObject({ onBlockPage: false });
    page.signs = signs({});
    await tick(60);
    expect(await r.waitForPerson("shop")).toMatchObject({ status: "with_person" });
  });

  it("after 15 minutes when nobody finishes, also when no call waits, and says so", async () => {
    expect(HANDOFF_TIMES).toEqual({ limitMs: 15 * 60_000, waitMs: 45_000, pollMs: 1_000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const r = registry({ handoff: HANDOFF_TIMES });
      const { done } = await given(r);
      const early = r.waitForPerson("shop");
      await vi.advanceTimersByTimeAsync(44_900);
      let answered = false;
      void early.then(() => (answered = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(await early).toMatchObject({ status: "with_person" });
      await vi.advanceTimersByTimeAsync(15 * 60_000 - 45_100);
      expect(done.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(done.closed).toBe(true);
      vi.useRealTimers();
      expect(await r.waitForPerson("shop")).toEqual({
        status: "timed_out",
        text: expect.stringMatching(/^Nobody finished within 15 min, so the handoff is over and the browser is yours again\. Tell your user/),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("with the session when the window is closed, for a call that waits and for a later one", async () => {
    const r = registry({ handoff: { ...SHORT, waitMs: 5_000 } });
    await given(r);
    const waiting = r.waitForPerson("shop");
    const all = launched[0]!.fake.pages();
    await Promise.all(all.map((p) => p.close()));
    await expect(waiting).rejects.toMatchObject({ code: "session_lost" });
    await expect(waiting).rejects.toThrow("it crashed or was closed. Its tabs and its sign-ins are gone.");
    await expect(r.waitForPerson("shop")).rejects.toMatchObject({ code: "session_lost" });
    expect(launched[0]!.closedWith).toBeDefined();
    expect(r.list()).toEqual([]);
  });

  it("with the session when the browser crashes or the server stops", async () => {
    for (const over of [() => launched.at(-1)!.disappear(), (r: BrowserSessionRegistry) => void r.stop(0)]) {
      const r = registry({ handoff: { ...SHORT, waitMs: 5_000 } });
      await given(r);
      const waiting = r.waitForPerson("shop");
      await tick();
      over(r);
      await expect(waiting).rejects.toMatchObject({ code: "session_lost" });
    }
  });

  it("and is told once: by the call that waited, or else in the reply of the next one", async () => {
    const r = registry();
    for (const waits of [true, false]) {
      await (waits ? given(r) : r.handOver("shop"));
      await tabs().done.close();
      if (waits) await vi.waitFor(async () => expect(await r.waitForPerson("shop")).toMatchObject({ status: "done" }));
      else await vi.waitFor(() => expect(r.list()[0]!.busyWith).toBeUndefined());
      const next = await r.run({ name: "shop", tool: "see" }, nothing);
      expect(next.notices.map((n) => n.code)).toEqual(waits ? [] : ["handoff_over"]);
      expect((await r.run({ name: "shop", tool: "see" }, nothing)).notices).toEqual([]);
    }
  });
});

describe("which sites open for the person", () => {
  it.each([
    ["the session's", { ...WINDOW, sites: ["shop.example"] }, ["shop.example"]],
    ["WebKit's", { ...WINDOW, browser: "webkit" as const }, ["localhost", "shop.example"]],
    ["any", WINDOW, undefined],
  ])("is said to them and to the caller: %s", async (_whose, options, sites) => {
    const r = registry({
      policy: () => ({ ...policyFromEnv(), allowHosts: [{ host: "shop.example" }] }),
      launch: async (opts) => {
        const browser = new FakeBrowser(opts);
        launched.push(browser);
        // As the real launch does.
        if (opts.browser === "webkit") currentNetGuard()!.sites = new LocalPages(currentNetGuard()!.policy);
        return browser;
      },
    });
    await r.run({ name: "shop", tool: "act", options }, visit);
    expect((await r.handOver("shop")).sites).toEqual(sites);
    if (sites) expect(tabs().done.html).toContain(`Only these sites open here: ${sites.join(", ")}.`);
    else expect(tabs().done.html).not.toContain("Only these sites");
  });
});

describe("what a person did with the browser", () => {
  it("is not told: which sites it was kept from, a tab too many, what a simulated answer was used for", async () => {
    const r = registry();
    const { done } = await given(r, { ...WINDOW, sites: ["shop.example"] });
    const { launch, fake } = launched[0]!;
    launch.siteScope!.refuse({ url: "https://bank.example/ana", newTab: false });
    for (let i = 0; i < 12; i++) await fake.newPage();
    await done.close();
    const ended = await vi.waitFor(async () => {
      const state = await r.waitForPerson("shop");
      expect(state.status).toBe("done");
      return state as { text: string };
    });
    expect(ended.text).toContain("Meanwhile the window was kept from a site that is not one of this session's (shop.example).");
    const next = await r.run({ name: "shop", tool: "see" }, async (lease) => {
      await lease.addClosingNotices();
      return lease;
    });
    expect(JSON.stringify([ended, next.notices, r.list()])).not.toContain("bank.example");
    expect(next.notices).toEqual([]);
  });

  it("leaves tabs that are theirs: listed as such, used and closed only after switching to them", async () => {
    const r = registry();
    const { page, done } = await given(r);
    const { fake } = launched[0]!;
    const theirs = await fake.newPage();
    await theirs.goto("https://mail.example/inbox");
    await done.close();
    await vi.waitFor(async () => expect(await r.waitForPerson("shop")).toMatchObject({ text: expect.stringContaining("1 tab was opened meanwhile.") }));
    await r.run({ name: "shop", tool: "act", needsPage: true }, async (lease) => {
      expect(lease.page).toBe(page);
      const tabs = new Tabs(lease.page, lease.context, { consoleErrors: [], settle: false, onSwitch: lease.usePage });
      const list = await tabs.list();
      expect(list.map((t) => t.opened_by)).toEqual([undefined, "person"]);
      expect(list[0]!.current).toBe(true);
      await expect(tabs.close(1)).rejects.toThrow("Tab 1 was opened by the person who had the browser, so it was not closed. To close it, switch to it first");
      // And the steps do not end up in it because their own tab is gone.
      await expect(tabs.close(0)).rejects.toThrow("the person who had the browser opened the others");
      expect(fake.pages()).toEqual([page, theirs]);
      await tabs.switchTo(1, 100);
      await tabs.close(undefined);
      expect(fake.pages()).toEqual([page]);
      expect(tabs.page).toBe(page);
      // One that opens from now on is not theirs.
      await fake.newPage();
      expect((await tabs.list()).map((t) => t.opened_by)).toEqual([undefined, undefined]);
      tabs.stop();
    });
  });

  it("does not move the next call into a tab of theirs when the one it worked in was closed", async () => {
    const r = registry();
    const { page, done } = await given(r);
    const theirs = await launched[0]!.fake.newPage();
    await theirs.goto("https://mail.example/inbox");
    await page.close();
    await done.close();
    await vi.waitFor(async () => expect(await r.waitForPerson("shop")).toMatchObject({ status: "done" }));
    await expect(r.run({ name: "shop", tool: "see", needsPage: true }, nothing)).rejects.toThrow("The tab that session shop was working in was closed. An empty one was opened instead.");
    // A tab step can still go there.
    const act = await r.run({ name: "shop", tool: "act", needsPage: true }, nothing);
    expect(act.page.url()).toBe("about:blank");
    expect(act.page).not.toBe(theirs);
  });

  it("tells the network guard's navigation, which keeps only the last one, that it was them", async () => {
    const r = registry();
    const scope = await r.run({ name: "shop", tool: "act", options: WINDOW }, async (lease) => {
      await visit(lease);
      return currentNetGuard()!;
    });
    await r.handOver("shop");
    expect(scope.withPerson).toBe(true);
    await tabs().done.close();
    await vi.waitFor(() => expect(scope.withPerson).toBe(false));
  });
});

describe("a session without a window", () => {
  const cookie = (name: string, expires: number) => ({ name, value: "1", expires, domain: "shop.example", path: "/" });

  it("with a profile is opened again with one, on the same page, with its cookies", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act", options: { ...SAVED, locale: "de-DE" }, viewport: { width: 500, height: 600 } }, visit);
    launched[0]!.fake.jar = [cookie("user", 2e9), cookie("half-signed-in", -1)];
    launched[0]!.closeTakesMs = 30;
    await launched[0]!.fake.newPage();
    const handing = r.handOver("shop");
    await tick(10);
    // It waits, and finds the session in its place, not one of its own.
    const waiting = r.run({ name: "shop", tool: "see" }, nothing);
    const handed = await handing;
    expect(handed).toEqual({
      state: { status: "with_person", onBlockPage: false, msLeft: expect.any(Number) },
      sites: ["shop.example"],
      reopened: { otherTabs: 1, pageMissing: false, notSaved: false },
    });
    await expect(waiting).rejects.toMatchObject({ code: "handed_over" });
    expect(launched).toHaveLength(2);
    expect(launched[0]!.closedWith).toBeDefined();
    expect(launched[1]!.launch).toMatchObject({ headless: false, locale: "de-DE", userDataDir: launched[0]!.launch.userDataDir });
    expect(launched[1]!.fake.jar).toEqual([cookie("user", 2e9), cookie("half-signed-in", -1)]);
    const { page, done } = tabs();
    expect(page.url()).toBe(AT);
    expect(page.viewport).toEqual({ width: 500, height: 600 });

    await done.close();
    await vi.waitFor(async () => expect(await r.waitForPerson("shop")).toMatchObject({ status: "done" }));
    // A caller that says `headless: true` each time did not ask for the window.
    const next = await r.run({ name: "shop", tool: "see", needsPage: true, options: { ...SAVED, headless: true } }, nothing);
    expect(next.page).toBe(page);
  });

  it("says when its page did not load again, or its old browser may not have saved all", async () => {
    const r = registry({
      launch: async (opts) => {
        const browser = new FakeBrowser(opts);
        if (launched.length === 0) browser.killed = true;
        else {
          browser.fake.pages()[0]!.goto = async () => {
            throw new Error("net::ERR_CONNECTION_REFUSED");
          };
        }
        launched.push(browser);
        return browser;
      },
    });
    await r.run({ name: "shop", tool: "act", options: SAVED }, visit);
    expect((await r.handOver("shop")).reopened).toEqual({ otherTabs: 0, pageMissing: true, notSaved: true });
  });

  it("is closed when it cannot be handed over with its window open", async () => {
    const r = registry({
      launch: async (opts) => {
        const browser = new FakeBrowser(opts);
        if (!opts.headless) {
          browser.fake.newPage = async () => {
            throw new Error("no more tabs");
          };
        }
        launched.push(browser);
        return browser;
      },
    });
    await r.run({ name: "shop", tool: "act", options: SAVED }, visit);
    await expect(r.handOver("shop")).rejects.toThrow("no more tabs");
    expect(launched[1]!.closedWith).toBeDefined();
    expect(r.list()).toEqual([]);
  });

  it("without a profile cannot be handed over, and stays as it is", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act" }, visit);
    const call = r.handOver("shop");
    await expect(call).rejects.toMatchObject({ name: "SessionArgumentError" });
    await expect(call).rejects.toThrow("Session shop has no window, and no saved profile to keep its sign-ins in while it is opened again with one. Close it, and open the page again with `headless: false`");
    await r.run({ name: "shop", tool: "see", needsPage: true }, nothing);
    expect(launched).toHaveLength(1);
  });

  it("stays as it is when this machine cannot show one", async () => {
    const r = registry({ whyNoWindow: () => "This machine has no screen." });
    await r.run({ name: "shop", tool: "act", options: SAVED }, visit);
    await expect(r.handOver("shop")).rejects.toThrow("This machine has no screen.");
    await r.run({ name: "shop", tool: "see", needsPage: true }, nothing);
    expect(launched).toHaveLength(1);
  });

  it("is closed when the one with a window does not start, and the next call opens it without one", async () => {
    const r = registry({
      launch: async (opts) => {
        if (!opts.headless) throw new Error("no window here");
        const browser = new FakeBrowser(opts);
        launched.push(browser);
        return browser;
      },
    });
    await r.run({ name: "shop", tool: "act", options: SAVED }, visit);
    await expect(r.handOver("shop")).rejects.toThrow(
      "Session shop could not be opened again with a window, and is closed now.\nIts sign-ins are kept in the profile work: a call with a url opens it again without a window.\nDetail: no window here",
    );
    const next = await r.run({ name: "shop", tool: "see" }, nothing);
    expect(next.settings).toMatchObject({ headless: true, ...SAVED });
  });
});

describe("a handoff that cannot begin", () => {
  it("needs a session with a page", async () => {
    const r = registry();
    await expect(r.handOver("shop")).rejects.toThrow("There is no session shop. Open the page first with see or act, `session` and `headless: false`.");
    await r.run({ name: "shop", tool: "act", options: WINDOW }, nothing);
    await expect(r.handOver("shop")).rejects.toThrow("Session shop has no page open now. Open the page first");
    await expect(r.handOver("../x")).rejects.toThrow("not a usable session name");
    expect(launched).toHaveLength(1);
  });

  it("leaves nothing to wait for", async () => {
    const r = registry();
    await expect(r.waitForPerson("shop")).rejects.toThrow("Session shop is not with a person, so there is nobody to wait for.");
    await r.run({ name: "shop", tool: "act", options: WINDOW }, visit);
    await expect(r.waitForPerson("shop")).rejects.toMatchObject({ name: "SessionArgumentError" });
  });

  it("leaves the session as it was when its tab cannot be opened", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act", options: WINDOW }, visit);
    launched[0]!.fake.newPage = async () => {
      throw new Error("no more tabs");
    };
    await expect(r.handOver("shop")).rejects.toThrow("no more tabs");
    const { page, context } = await r.run({ name: "shop", tool: "see", needsPage: true }, nothing);
    expect(launched[0]!.fake.listenerCount("dialog")).toBe(0);
    // Or cannot be filled: then it does not stay.
    launched[0]!.fake.newPage = FakeContext.prototype.newPage;
    page.bringToFront = async () => {
      throw new Error("not to the front");
    };
    await expect(r.handOver("shop")).rejects.toThrow("not to the front");
    expect(context.pages()).toEqual([page]);
  });
});

describe("waiting for the person", () => {
  it("100 times in vain leaves no waiter, no timer and no listener behind", async () => {
    const r = registry();
    await given(r);
    const handoff = vi.spyOn(Handoff.prototype, "wait");
    const { signal } = new AbortController();
    const timers = (): number => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
    await r.waitForPerson("shop", signal);
    const before = timers();
    for (let i = 0; i < 100; i++) expect(await r.waitForPerson("shop", signal)).toMatchObject({ status: "with_person" });
    expect(handoff).toHaveBeenCalledTimes(101);
    expect((handoff.mock.contexts[0] as Handoff).waiters).toBe(0);
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
    expect(timers()).toBeLessThanOrEqual(before);
    handoff.mockRestore();
  });

  it("leaves no timer behind when it ends", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const r = registry({ handoff: HANDOFF_TIMES });
      await r.run({ name: "shop", tool: "act", options: WINDOW }, visit);
      launched[0]!.fake.pages()[0]!.signs = CAPTCHA;
      const before = vi.getTimerCount();
      await r.handOver("shop");
      const waiting = [r.waitForPerson("shop"), r.waitForPerson("shop")];
      await vi.advanceTimersByTimeAsync(3_100);
      // The 15 minutes, the next look at the page, and the two calls. Not the idle time, which is over.
      expect(vi.getTimerCount()).toBe(before - 1 + 4);
      await tabs().done.close();
      await vi.advanceTimersByTimeAsync(300);
      for (const wait of waiting) expect(await wait).toMatchObject({ status: "done" });
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops when its call is cancelled, and the person keeps the browser", async () => {
    const r = registry({ handoff: { ...SHORT, waitMs: 5_000 } });
    await given(r);
    const wait = vi.spyOn(Handoff.prototype, "wait");
    const cancel = new AbortController();
    const waiting = r.waitForPerson("shop", cancel.signal);
    await tick();
    expect((wait.mock.contexts[0] as Handoff).waiters).toBe(1);
    cancel.abort("not needed");
    await expect(waiting).rejects.toBeInstanceOf(CallCancelledError);
    await expect(r.waitForPerson("shop", cancel.signal)).rejects.toBeInstanceOf(CallCancelledError);
    expect((wait.mock.contexts[0] as Handoff).waiters).toBe(0);
    expect(r.list()[0]!.busyWith).toBe("a person");
    wait.mockRestore();
  });
});
