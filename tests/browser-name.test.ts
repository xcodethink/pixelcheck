/**
 * Which browser a page is open in, and what the ones besides Chromium are
 * asked for that they cannot do.
 */
import { describe, expect, it } from "vitest";

import {
  BROWSER_NAMES,
  browserNameOf,
  checkBrowser,
  errorPageOf,
  isAborted,
  refuseUnsupported,
} from "../src/core/browser/browser-name.js";

/** A page of the browser `name`; without one, a page that cannot say, as a stand-in in a test. */
function page(name?: string, url = "https://shop.example/", documentUri = url): never {
  return {
    url: () => url,
    evaluate: async () => documentUri,
    ...(name === undefined ? {} : { context: () => ({ browser: () => ({ browserType: () => ({ name: () => name }) }) }) }),
  } as never;
}

describe("checkBrowser", () => {
  it.each([...BROWSER_NAMES])("takes %s", (name) => {
    expect(checkBrowser(name)).toBe(name);
  });

  it.each([undefined, null])("leaves the choice open for %s", (value) => {
    expect(checkBrowser(value)).toBeUndefined();
  });

  it.each(["chrome", "Firefox", "", 1, ["firefox"]])("refuses %j and names the browsers there are", (value) => {
    // Going on in Chromium would report on it what the caller takes for another browser.
    expect(() => checkBrowser(value)).toThrow(/`browser` must be one of chromium, firefox/);
  });
});

describe("browserNameOf", () => {
  it("is the browser the page is open in", () => {
    expect(browserNameOf(page("firefox"))).toBe("firefox");
    expect(browserNameOf(page("chromium"))).toBe("chromium");
  });

  it("is Chromium when the page cannot say", () => {
    expect(browserNameOf(page())).toBe("chromium");
    expect(browserNameOf({ context: () => ({ browser: () => null }) } as never)).toBe("chromium");
  });
});

describe("isAborted", () => {
  it.each(["net::ERR_ABORTED", "NS_BINDING_ABORTED"])("knows a request the page or the browser gave up: %s", (text) => {
    expect(isAborted(text)).toBe(true);
  });

  it.each(["net::ERR_CONNECTION_REFUSED", "NS_ERROR_CONNECTION_REFUSED", ""])("is false for %j", (text) => {
    expect(isAborted(text)).toBe(false);
  });
});

describe("errorPageOf", () => {
  it("is the browser's own page in place of one that did not load", async () => {
    expect(await errorPageOf(page("chromium", "chrome-error://chromewebdata/"))).toBe("chrome-error://chromewebdata/");
    // Firefox keeps the address that failed; only the document says what it is.
    const failed = "about:neterror?e=connectionFailure";
    expect(await errorPageOf(page("firefox", "http://localhost:3000/", failed))).toBe(failed);
    expect(await errorPageOf(page("firefox", "https://localhost:3000/", "about:certerror?e=nssBadCert"))).toMatch(/^about:certerror/);
  });

  it("is undefined for a page", async () => {
    expect(await errorPageOf(page("chromium"))).toBeUndefined();
    expect(await errorPageOf(page("firefox"))).toBeUndefined();
  });

  it("is undefined when the page does not answer the question", async () => {
    const closed = { ...(page("firefox") as object), evaluate: async () => Promise.reject(new Error("closed")) };
    expect(await errorPageOf(closed as never)).toBeUndefined();
    expect(await errorPageOf({})).toBeUndefined();
  });
});

describe("refuseUnsupported", () => {
  it("lets Chromium do everything", () => {
    expect(() => refuseUnsupported("chromium", { naturalLanguage: true, networkProfile: "slow-3g", sites: true, profile: true })).not.toThrow();
  });

  it("lets Firefox do what it can", () => {
    expect(() => refuseUnsupported("firefox", {})).not.toThrow();
    // Not slowed down at all, so nothing is missing.
    expect(() => refuseUnsupported("firefox", { networkProfile: "broadband" })).not.toThrow();
  });

  it.each([
    [{ naturalLanguage: true }, /natural-language steps .*only in Chromium.*fixed steps.*leave out `browser`/is],
    [{ networkProfile: "slow-3g" }, /slow-3g.*only.*Chromium.*network_profile: "none".*leave out `browser`/is],
    [{ sites: true }, /`sites`.*only.*Chromium.*leave out `browser`/is],
    [{ profile: true, sites: true }, /`profile`.*only.*Chromium.*leave out `browser`/is],
  ])("refuses %j in Firefox and says what to do instead", (uses, text) => {
    expect(() => refuseUnsupported("firefox", uses)).toThrow(text);
    expect(() => refuseUnsupported("firefox", uses)).toThrow(/Firefox/);
    // Whole in a reply, whose first line is cut at 200 characters.
    expect(() => refuseUnsupported("firefox", uses)).toThrow(/^.{1,200}$/);
  });
});
