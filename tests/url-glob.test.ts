/**
 * Address patterns of network rules. The expected values are what
 * Playwright's `page.route` does with the same pattern and address, so a
 * rule can be copied into a test file unchanged.
 */
import { describe, expect, it } from "vitest";

import { UrlGlobError, urlGlob } from "../src/core/url-glob.js";

const matches = (pattern: string, url: string): boolean => urlGlob(pattern)(url);

describe("urlGlob", () => {
  it.each([
    ["**/api/orders", "http://localhost:3000/api/orders", true],
    ["**/api/orders", "http://localhost:3000/v2/api/orders", true],
    ["**/api/orders", "http://localhost:3000/api/orders/7", false],
    ["**/api/orders", "http://localhost:3000/api/orders?page=2", false],
    ["**/api/orders*", "http://localhost:3000/api/orders?page=2", true],
    ["**/api/orders*", "http://localhost:3000/api/orders/7", false],
    ["**/api/**", "http://localhost:3000/api/orders/7?x=1", true],
    ["**/api/*/items", "http://localhost:3000/api/7/items", true],
    ["**/api/*/items", "http://localhost:3000/api/7/8/items", false],
    ["**/a/**/b", "http://h/a/b", true],
    ["**/a/**/b", "http://h/a/x/y/b", true],
    ["**/a/**/b", "http://h/a//b", false],
    ["**", "http://h/", true],
    ["*", "http://h/", false],
    ["*://h/x", "https://h/x", true],
    ["**/*.{png,jpg}", "http://h/a/b.jpg", true],
    ["**/*.{png,jpg}", "http://h/a/b.gif", false],
    ["{http,https}://h/x", "https://h/x", true],
    // A question mark is a question mark, not a wildcard.
    ["**/x?a=1", "http://h/x?a=1", true],
    ["**/x?a=1", "http://h/xya=1", false],
    ["**/a\\*b", "http://h/a*b", true],
    ["**/a\\*b", "http://h/axb", false],
    ["**/a.b", "http://h/axb", false],
    ["http://localhost:3000/api", "http://localhost:3000/api", true],
    ["http://localhost:3000/api", "http://localhost:3001/api", false],
    ["http://LOCALHOST:3000/Api", "http://localhost:3000/Api", true],
    ["http://LOCALHOST:3000/Api", "http://localhost:3000/api", false],
    ["http://localhost:3000", "http://localhost:3000/", true],
    ["http://h:80/x", "http://h/x", true],
    ["http://*.example.com/x", "http://a.example.com/x", true],
    // Addresses hold these percent-encoded.
    ["**/đơn-hàng", "http://h/%C4%91%C6%A1n-h%C3%A0ng", true],
    ["**/a b", "http://h/a%20b", true],
    ["http://bücher.example/x", "http://xn--bcher-kva.example/x", true],
  ])("%s against %s: %s", (pattern, url, expected) => {
    expect(matches(pattern, url)).toBe(expected);
  });

  it.each([
    ["/api/orders", /Write "\*\*\/api\/orders"/],
    ["api/orders", /Write "\*\*\/api\/orders"/],
    ["localhost:3000/api", /Write "http:\/\/localhost:3000\/api"/],
    ["", /empty/],
    ["ws://h/socket", /WebSocket/],
    ["**/{a,b", /unmatched/],
    ["**/a}", /unmatched/],
    ["**/{a,{b,c}}", /inside another/],
    [`**/${"x".repeat(1000)}`, /longer than/],
    [`**/${"{a,b}".repeat(10)}`, /too many/],
    ["http://[x/y", /not an address/],
  ])("refuses %s", (pattern, why) => {
    expect(() => urlGlob(pattern)).toThrow(UrlGlobError);
    expect(() => urlGlob(pattern)).toThrow(why);
  });

  it("takes no longer for an address made to be slow", () => {
    const slow = urlGlob("**a**a**a**a**a**a**b");
    const url = `http://h/${"a".repeat(15_000)}`;
    const started = performance.now();
    expect(slow(url)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
