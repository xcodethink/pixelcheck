/** Whether a field is on the site a secret is bound to. The document the field is in decides, and only the browser says which one that is. */
import type { ElementHandle } from "playwright";
import { expect, it } from "vitest";
import { whyNotOn } from "../src/core/vault/origin-check.js";

const fieldAt = (address: string | null) => ({ ownerFrame: async () => (address === null ? null : { url: () => address }) }) as unknown as ElementHandle<Node>;
const BOUND = "https://login.shop.example";

it("a field in a document of the site may get the secret, whatever the rest of its address", async () => {
  expect(await whyNotOn(BOUND, fieldAt("https://login.shop.example/sign-in?next=/#form"))).toBeUndefined();
});

it.each([
  ["another site", "https://login.shop.example.evil.example/", "the field is on https://login.shop.example.evil.example"],
  ["another host of the site", "https://shop.example/", "the field is on https://shop.example"],
  ["the site without encryption", "http://login.shop.example/", "the field is on http://login.shop.example"],
  ["the site on another port", "https://login.shop.example:8443/", "the field is on https://login.shop.example:8443"],
  ["the site's name as a login of another one", "https://login.shop.example@evil.example/", "the field is on https://evil.example"],
  ["a frame a page filled itself", "about:blank", "the field is in a document that is not a page of a site (about:blank)"],
  ["a document with no address", "", "the field is in a document that is not a page of a site ()"],
  ["a file", "file:///home/user/login.html", expect.stringContaining("not a page of a site")],
  ["a document that is gone", null, "the document the field is in is gone"],
])("a field in %s does not", async (_what, address, why) => {
  expect(await whyNotOn(BOUND, fieldAt(address))).toEqual(why);
});
