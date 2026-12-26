/**
 * Browser sessions with a real Chromium: what one call leaves is there for
 * the next, behind the same network guard, until the session ends.
 *
 * The rules (who waits, limits, notices) are in tests/browser-sessions.test.ts
 * with a stand-in browser, and what happens when the server's process ends
 * in tests/integration/session-process-end.test.ts.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { gotoChecked, throwIfGuardRefused } from "../../src/core/net-guard/navigation.js";
import { policyFromEnv } from "../../src/core/net-guard/policy.js";
import { beginChainFor, runWithNetGuard } from "../../src/core/net-guard/scope.js";
import type { SessionLease } from "../../src/core/session/index.js";
import { HANDOFF_TIMES } from "../../src/core/session/handoff.js";
import { launchSessionBrowser, type SessionBrowser } from "../../src/core/session/launch.js";
import { EVICT_AFTER_IDLE_MS, SessionRecords } from "../../src/core/session/records.js";
import { BrowserSessionRegistry, type RegistryDeps } from "../../src/core/session/registry.js";

const POSIX = process.platform !== "win32";

let site: http.Server;
let origin: string;
let home: string;
let browsers: SessionBrowser[];
const registries: BrowserSessionRegistry[] = [];

/** Signs in on /in (for a day, or with ?short until the browser closes), and says on / whether it is. */
const pages = (req: http.IncomingMessage, res: http.ServerResponse): void => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/in") {
    res.setHeader("set-cookie", "user=ana; Max-Age=86400; Path=/");
  }
  if (url.pathname === "/out") {
    res.writeHead(302, { location: "http://10.255.255.1/admin" }).end();
    return;
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  const signedIn = /user=ana/.test(req.headers.cookie ?? "") ? "signed in" : "signed out";
  res.end(`<!doctype html><title>${url.pathname}</title><p id="state">${signedIn}</p><a id="out" href="/out">out</a>`);
};

beforeAll(async () => {
  site = http.createServer(pages);
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
});

afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-real-"));
  browsers = [];
});

afterEach(async () => {
  await Promise.all(registries.splice(0).map((r) => r.stop(1_000)));
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function registry(changes: Partial<RegistryDeps> = {}): BrowserSessionRegistry {
  const r = new BrowserSessionRegistry({
    launch: async (opts) => {
      const browser = await launchSessionBrowser(opts);
      browsers.push(browser);
      return browser;
    },
    records: new SessionRecords(path.join(home, "run")),
    policy: policyFromEnv,
    profileDir: (p) => path.join(home, "profiles", p),
    maxSessions: 3,
    maxOnMachine: 6,
    idleMs: 60_000,
    turnWaitMs: 30_000,
    handoff: HANDOFF_TIMES,
    whyNoWindow: () => undefined,
    ...changes,
  });
  registries.push(r);
  return r;
}

const open = (at: string) => async (lease: SessionLease) => {
  beginChainFor(lease.page, `${origin}${at}`);
  await gotoChecked(lease.page, `${origin}${at}`);
  return lease;
};
const state = (lease: SessionLease) => lease.page.locator("#state").textContent();
const codes = (lease: SessionLease) => lease.notices.map((n) => n.code);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Run `fn` as the server runs a call, and return the addresses the guard refused in it. */
async function asCall(fn: () => Promise<unknown>): Promise<string[]> {
  const { scope, result } = runWithNetGuard(policyFromEnv(), fn);
  await result;
  return scope.blocked.map((b) => b.target);
}

describe("a session in a real browser", () => {
  it("keeps the page and the sign-in from one call to the next", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act" }, open("/in"));
    await r.run({ name: "shop", tool: "act", needsPage: true }, (l) => l.page.evaluate(() => (document.title = "changed")));
    await r.run({ name: "shop", tool: "see", needsPage: true }, async (l) => {
      expect(l.page.url()).toBe(`${origin}/in`);
      expect(await l.page.title()).toBe("changed");
    });
    await r.run({ name: "shop", tool: "see" }, async (l) => {
      await open("/")(l);
      expect(await state(l)).toBe("signed in");
    });
    expect(browsers).toHaveLength(1);
    const pid = browsers[0]!.process!.pid;
    if (POSIX) expect(alive(-pid)).toBe(true);
    await r.close("shop");
    expect(alive(pid)).toBe(false);
  });

  it("has the settings it was opened with, and takes another viewport", async () => {
    const r = registry();
    const read = () => ({
      language: navigator.language,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      width: innerWidth,
    });
    const options = { locale: "de-DE", timezone: "Asia/Tokyo" };
    const first = await r.run({ name: "a", tool: "see", options }, async (l) => (await open("/")(l)).page.evaluate(read));
    expect(first).toEqual({ language: "de-DE", zone: "Asia/Tokyo", width: 1280 });
    const second = await r.run({ name: "a", tool: "see", needsPage: true, viewport: { width: 600, height: 700 } }, (l) =>
      l.page.evaluate(read),
    );
    expect(second).toEqual({ language: "de-DE", zone: "Asia/Tokyo", width: 600 });
  });

  it("keeps the sign-in of a saved profile when it is closed, and of no other", async () => {
    const r = registry();
    const saved = { name: "shop", tool: "act", options: { profile: "work", sites: ["127.0.0.1"] } };
    await r.run(saved, open("/in"));
    await r.close("shop");
    await r.run(saved, async (l) => expect(await state(await open("/")(l))).toBe("signed in"));
    await r.run({ name: "other", tool: "act" }, async (l) => expect(await state(await open("/")(l))).toBe("signed out"));
  });
});

describe("the network guard of a session", () => {
  const fetchIt = (address: string) => (l: SessionLease) =>
    l.page.evaluate((a) => fetch(a, { mode: "no-cors" }).then(() => "sent", () => "refused"), address);

  it("refuses private addresses in every call, and each reply names its own", async () => {
    const r = registry();
    const calls: string[][] = [];
    calls.push(await asCall(() => r.run({ name: "shop", tool: "act" }, open("/"))));
    for (const n of [1, 2]) {
      calls.push(await asCall(() => r.run({ name: "shop", tool: "see", needsPage: true }, fetchIt(`http://10.255.255.${n}/x`))));
    }
    expect(calls).toEqual([[], ["http://10.255.255.1/x"], ["http://10.255.255.2/x"]]);
  });

  it("stops a call whose click leads to a refused address, though an earlier call opened the page", async () => {
    const r = registry();
    await asCall(() => r.run({ name: "shop", tool: "act" }, open("/")));
    await asCall(() =>
      r.run({ name: "shop", tool: "act", needsPage: true }, async (l) => {
        await l.page.click("#out");
        await l.page.waitForLoadState();
        await expect(throwIfGuardRefused(l.page)).rejects.toThrow("refused http://10.255.255.1 (a private network address)");
      }),
    );
  });

  it("knows a tab the page opened at a refused address", async () => {
    const r = registry();
    await asCall(() =>
      r.run({ name: "shop", tool: "act" }, async (l) => {
        await open("/")(l);
        const opened = l.context.waitForEvent("page");
        await l.page.evaluate(() => void window.open("http://10.255.255.1/admin"));
        const tab = await opened;
        await tab.waitForLoadState();
        await expect(throwIfGuardRefused(tab)).rejects.toThrow("refused http://10.255.255.1");
      }),
    );
  });
});

describe("the sites of a session", () => {
  it("leave no tab behind in the browser when the page opened one for another site", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act", options: { sites: ["127.0.0.1"] } }, async (l) => {
      await open("/")(l);
      // Asked of the browser: a tab that never opened a page is not among the context's pages.
      const cdp = await l.context.browser()!.newBrowserCDPSession();
      const tabs = async () => (await cdp.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page").length;
      expect(await tabs()).toBe(1);
      await l.page.evaluate(() => void window.open("http://localhost:9/other"));
      await new Promise((res) => setTimeout(res, 500));
      expect(await tabs()).toBe(1);
      await l.addClosingNotices();
      expect(l.notices.map((n) => n.text)).toEqual([expect.stringContaining("was stopped: http://localhost:9, in a new tab.")]);
    });
  });
});

describe.skipIf(!POSIX)("a session whose browser fails", () => {
  it("does not say it is still signed in when its browser was killed a second after", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act" }, open("/in"));
    await new Promise((res) => setTimeout(res, 1_000));
    process.kill(-browsers[0]!.process!.pid, "SIGKILL");
    await expect(r.run({ name: "shop", tool: "see", needsPage: true }, async () => undefined)).rejects.toMatchObject({
      code: "session_lost",
    });
    const lease = await r.run({ name: "shop", tool: "see" }, open("/"));
    expect(codes(lease)).toEqual(["session_lost"]);
    expect(await r.run({ name: "shop", tool: "see", needsPage: true }, state)).toBe("signed out");
  });

  it("fails the call that was using the browser when it was killed", async () => {
    const r = registry();
    const call = r.run({ name: "shop", tool: "act" }, async (l) => {
      await open("/")(l);
      setTimeout(() => process.kill(-browsers[0]!.process!.pid, "SIGKILL"), 50);
      await l.page.waitForSelector("#never");
    });
    await expect(call).rejects.toMatchObject({ code: "session_lost" });
  });

  it("is replaced when the browser hangs, and the hung one is killed", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act" }, open("/"));
    const { pid } = browsers[0]!.process!;
    process.kill(-pid, "SIGSTOP");
    const start = Date.now();
    const lease = await r.run({ name: "shop", tool: "see" }, open("/"));
    expect(codes(lease)).toEqual(["session_lost"]);
    expect(alive(pid)).toBe(false);
    // Two seconds to answer, half a second to close, and a new browser.
    expect(Date.now() - start).toBeLessThan(process.env.CI ? 20_000 : 6_000);
  });

  it("is closed within five seconds when the browser hangs", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act" }, open("/"));
    const { pid } = browsers[0]!.process!;
    process.kill(-pid, "SIGSTOP");
    const start = Date.now();
    await r.close("shop");
    expect(Date.now() - start).toBeLessThan(process.env.CI ? 10_000 : 5_000);
    expect(alive(pid)).toBe(false);
    expect(fs.readdirSync(path.join(home, "run")).filter((n) => n.endsWith(".json"))).toEqual([]);
  });

  it("goes on in a new tab when the page crashed", async () => {
    const r = registry();
    await r.run({ name: "shop", tool: "act" }, async (l) => {
      await open("/in")(l);
      const crashed = l.page.waitForEvent("crash");
      l.page.goto("chrome://crash").catch(() => undefined);
      await crashed;
    });
    const lease = await r.run({ name: "shop", tool: "see" }, async (l) => {
      expect(await state(await open("/")(l))).toBe("signed in");
      return l;
    });
    expect(codes(lease)).toEqual(["tab_replaced"]);
    expect(browsers).toHaveLength(1);
  });

  it("is told when another process took its place on the machine", async () => {
    const records = (clock: () => number) => new SessionRecords(path.join(home, "run"), clock);
    const mine = registry({ maxOnMachine: 1, records: records(Date.now) });
    const theirs = registry({ maxOnMachine: 1, records: records(() => Date.now() + EVICT_AFTER_IDLE_MS + 1_000) });
    await mine.run({ name: "shop", tool: "act" }, open("/"));
    await theirs.run({ name: "new", tool: "act" }, open("/"));
    await expect(mine.run({ name: "shop", tool: "see", needsPage: true }, async () => undefined)).rejects.toThrow(
      "closed to make room for another one",
    );
    expect(alive(browsers[0]!.process!.pid)).toBe(false);
    expect(alive(browsers[1]!.process!.pid)).toBe(true);
  });
});
