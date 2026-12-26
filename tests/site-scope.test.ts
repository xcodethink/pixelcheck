/** Which addresses a session's list of sites lets its tabs open, and which lists are refused. */
import { describe, expect, it } from "vitest";

import { checkSites, MAX_SITES, SiteScope } from "../src/core/session/site-scope.js";

const allows = (site: string, url: string): boolean => new SiteScope(checkSites([site])).allows(url);

describe("a site on the list", () => {
  it.each([
    ["shop.example", "https://shop.example/a?b#c", true],
    ["shop.example", "http://shop.example:8080/", true],
    ["Shop.Example", "https://SHOP.example./", true],
    ["shop.example", "https://www.shop.example/", false],
    ["shop.example", "https://shop.example.evil.test/", false],
    ["shop.example", "https://evilshop.example/", false],
    ["shop.example", "https://shop.example@evil.test/", false],
    ["*.shop.example", "https://shop.example/", true],
    ["*.shop.example", "https://a.b.shop.example/", true],
    ["*.shop.example", "https://evilshop.example/", false],
    ["localhost:3000", "http://localhost:3000/", true],
    ["localhost:3000", "http://localhost:3001/", false],
    ["localhost:3000", "http://127.0.0.1:3000/", false],
    ["*.localhost:3000", "http://app.localhost:3000/", true],
    ["shop.example:443", "https://shop.example/", true],
    ["shop.example:443", "http://shop.example/", false],
    ["shop.example:80", "http://shop.example/", true],
    ["[::1]:3000", "http://[::1]:3000/", true],
    ["bücher.example", "https://xn--bcher-kva.example/", true],
  ])("%s, for %s: %s", (site, url, expected) => {
    expect(allows(site, url)).toBe(expected);
  });

  it("does not limit what belongs to no site, and knows the page that made a blob", () => {
    for (const url of ["about:blank", "about:srcdoc", "data:text/html,x", "chrome-error://chromewebdata/", "blob:https://shop.example/1-2"]) {
      expect(allows("shop.example", url)).toBe(true);
    }
    expect(allows("shop.example", "blob:https://other.example/1-2")).toBe(false);
    expect(allows("shop.example", "not an address")).toBe(false);
  });

  it("gets the cookies of its own name, of the names above it, and with * of those under it", () => {
    const one = new SiteScope(["app.shop.example"]);
    const all = new SiteScope(["*.shop.example"]);
    expect(["app.shop.example", ".shop.example", "ads.example", "www.shop.example"].map((d) => one.getsCookiesOf(d))).toEqual([true, true, false, false]);
    expect(["app.shop.example", ".shop.example", "ads.example"].map((d) => all.getsCookiesOf(d))).toEqual([true, true, false]);
  });
});

describe("a list of sites", () => {
  it("has each site once, in one spelling", () => {
    expect(checkSites(["Shop.Example", " shop.example ", "*.shop.example", "localhost:3000", "shop.example:443"])).toEqual([
      "shop.example",
      "*.shop.example",
      "localhost:3000",
      "shop.example:443",
    ]);
  });

  it.each([["https://shop.example/"], ["shop.example/login"], ["*"], ["*.com"], ["a.*.example"], ["*.127.0.0.1"], ["shop.example:99999"], [""], ["user@shop.example"], [7]])(
    "is refused with %j in it, and the message says how to write one",
    (entry) => {
      const check = () => checkSites(["shop.example", entry]);
      expect(check).toThrow(`${JSON.stringify(entry)} in \`sites\` is not a site. Write a host name without https:// or a path`);
      expect(check).toThrow(expect.objectContaining({ name: "SessionArgumentError" }));
    },
  );

  it("is refused when it is empty, too long, or no list", () => {
    for (const given of [[], "shop.example", {}, null, Array.from({ length: MAX_SITES + 1 }, (_, i) => `s${i}.example`)]) {
      expect(() => checkSites(given)).toThrow("`sites` must be a list of 1 to 20 sites");
    }
  });
});

describe("what a list has refused", () => {
  it("is told once, and not when an error has said it, also when that came first", () => {
    const scope = new SiteScope(["shop.example"]);
    scope.beginCall();
    scope.refuse({ url: "https://a.example/", newTab: false });
    scope.refuse({ url: "https://a.example/", newTab: false });
    scope.refuse({ url: "https://b.example/", newTab: true });
    scope.tell("https://b.example/");
    scope.tell("https://c.example/");
    scope.refuse({ url: "https://c.example/", newTab: false });
    expect(scope.takeUntold()).toEqual([{ url: "https://a.example/", newTab: false }]);
    expect(scope.takeUntold()).toEqual([]);
    scope.beginCall();
    scope.refuse({ url: "https://c.example/", newTab: false });
    expect(scope.takeUntold()).toHaveLength(1);
  });

  it("is told again when the page did open after all, since the tab is empty then", () => {
    const scope = new SiteScope(["shop.example"]);
    scope.beginCall();
    scope.tell("https://a.example/");
    scope.refuse({ url: "https://a.example/", newTab: false, opened: true });
    expect(scope.takeUntold()).toEqual([{ url: "https://a.example/", newTab: false, opened: true }]);
  });

  it("is kept only for the first ten places", () => {
    const scope = new SiteScope(["shop.example"]);
    for (let i = 0; i < 30; i++) scope.refuse({ url: `https://s${i}.example/`, newTab: false });
    expect(scope.takeUntold()).toHaveLength(10);
  });
});
