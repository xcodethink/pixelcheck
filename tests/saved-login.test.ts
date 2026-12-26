/**
 * When a reply says that a sign-in is saved. The times are Chromium's own,
 * measured by killing it: tests/integration/saved-login.test.ts does so.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { Cookie } from "playwright";

import { SavedLogin, type StorageChange } from "../src/core/session/saved-login.js";
import { SiteScope } from "../src/core/session/site-scope.js";

const SECOND = 1_000;
let clock: number;
let login: SavedLogin;

beforeEach(() => {
  clock = 1_000_000;
  login = new SavedLogin("work", new SiteScope(["shop.example"]), () => clock);
});

const cookie = (name: string, value = "1", changes: Partial<Cookie> = {}): Cookie => ({
  name,
  value,
  domain: "shop.example",
  path: "/",
  expires: 2e9,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
  ...changes,
});
const after = (...cookies: Cookie[]) => login.afterCall(cookies).map((n) => n.code);
const stores = (key: string, bytes = 20, origin = "https://shop.example") => login.storageChanged({ origin, key, bytes } satisfies StorageChange);

describe("a changed cookie", () => {
  it("is not saved for about 30 seconds, and that it is saved then is said once", () => {
    login.begin([]);
    expect(after()).toEqual([]);
    const [notice] = login.afterCall([cookie("user")]);
    expect(notice).toEqual({
      code: "login_not_saved_yet",
      text:
        "Cookies or page storage changed, and the browser has not written them to the profile work yet. " +
        "They are saved in about 32 s, or at once when the session is closed.",
    });
    clock += 20 * SECOND;
    expect(login.afterCall([cookie("user")])[0]!.text).toContain("in about 12 s");
    clock += 13 * SECOND;
    expect(login.notWrittenMs).toBe(0);
    expect(after(cookie("user"))).toEqual(["login_saved"]);
    expect(after(cookie("user"))).toEqual([]);
  });

  it("counts from the last change: another value, another date, or one that is gone", () => {
    login.begin([cookie("user"), cookie("lang")]);
    expect(after(cookie("lang"), cookie("user"))).toEqual([]);
    for (const now of [[cookie("user", "2"), cookie("lang")], [cookie("user", "2", { expires: 2.1e9 }), cookie("lang")], [cookie("lang")]]) {
      clock += 10 * SECOND;
      expect(after(...now)).toEqual(["login_not_saved_yet"]);
      expect(login.notWrittenMs).toBe(32 * SECOND);
    }
  });

  it("does not matter when it is another site's", () => {
    login.begin([]);
    expect(after(cookie("id", "1", { domain: ".ads.example" }), cookie("s", "1", { domain: ".ads.example", expires: -1 }))).toEqual([]);
  });

  it("without an expiry date is never saved: said when one is new, with how many there are", () => {
    login.begin([]);
    const first = login.afterCall([cookie("sid", "1", { expires: -1 })]);
    expect(first.map((n) => n.code)).toEqual(["login_not_saved_yet", "login_not_kept"]);
    expect(first[1]!.text).toBe(
      "1 cookie has no expiry date, so it is not saved and is gone when this browser closes. " +
        "If the site signs in with such a cookie, it asks to sign in again after that.",
    );
    expect(after(cookie("sid", "2", { expires: -1 }))).toEqual(["login_not_saved_yet"]);
    const both = login.afterCall([cookie("sid", "2", { expires: -1 }), cookie("csrf", "1", { expires: -1 })]);
    expect(both[1]!.text).toMatch(/^2 cookies have no expiry date, so they are not saved and are gone/);
  });
});

describe("changed page storage", () => {
  it("is written after 5 seconds the first time, and then at most once a minute", () => {
    login.begin([]);
    stores("visits");
    expect(login.notWrittenMs).toBe(7 * SECOND);
    clock += 8 * SECOND;
    expect(login.notWrittenMs).toBe(0);
    // The second write waits until a minute after the first change.
    stores("token");
    expect(login.notWrittenMs).toBe(54 * SECOND);
    clock += 10 * SECOND;
    stores("token");
    expect(login.notWrittenMs).toBe(44 * SECOND);
    expect(after()).toEqual(["login_not_saved_yet"]);
    clock += 300 * SECOND;
    stores("token");
    expect(login.notWrittenMs).toBe(7 * SECOND);
  });

  it("is not promised for a write it may have just missed", () => {
    login.begin([]);
    stores("visits");
    clock += 3 * SECOND;
    stores("early");
    expect(login.notWrittenMs).toBe(4 * SECOND);
    // The write comes 5 seconds after the first change, or a moment sooner than it looks from here.
    clock += 1.5 * SECOND;
    stores("token");
    expect(login.notWrittenMs).toBe((60 - 4.5 + 2) * SECOND);
  });

  it("takes longer when it is much: 10 MB an hour", () => {
    login.begin([]);
    stores("cache", 1024 * 1024);
    clock += 8 * SECOND;
    stores("token");
    expect(login.notWrittenMs).toBe((360 - 8 + 2) * SECOND);
  });

  it("does not matter when it is another site's, a frame's for example", () => {
    login.begin([]);
    stores("id", 20, "https://ads.example");
    expect(login.notWrittenMs).toBe(0);
    expect(after()).toEqual([]);
  });
});
