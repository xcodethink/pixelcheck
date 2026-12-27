/**
 * Which site a secret belongs to, and whether a field is on it.
 *
 * A secret is bound to one origin: protocol, host and port. What decides is
 * the document the field is in, not the page around it: a sign-in page can
 * be a frame of another site's page, and the frame of another site can be in
 * the page of the right one.
 *
 * The address comes from the browser, not from the page, which could tell
 * anything. Nobody can wave a mismatch through.
 */
import type { ElementHandle } from "playwright";

import { isExplicitLoopback } from "../net-guard/host-class.js";
import { redactUrl } from "../url-redaction.js";
import { VaultError } from "./errors.js";

/** The origin of `site`, as a user writes it. Throws a {@link VaultError} when no secret can be bound to it. */
export function siteOrigin(site: string): string {
  const url = URL.canParse(site) ? new URL(site) : undefined;
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || url.hostname.includes("*")) {
    throw new VaultError(`${JSON.stringify(site.slice(0, 200))} is not a site a secret can be bound to. Write one address with its protocol, such as https://test.example.com or http://localhost:3000.`);
  }
  if (url.protocol === "http:" && !isExplicitLoopback(url.hostname)) {
    throw new VaultError(`${url.origin} is not encrypted: a password typed there can be read on its way. Only a site on this machine can use http.`);
  }
  return url.origin;
}

/** Why a value bound to `origin` must not go into `field`. Undefined when the field's document is of that origin. */
export async function whyNotOn(origin: string, field: ElementHandle<Node>): Promise<string | undefined> {
  const frame = await field.ownerFrame();
  if (!frame) return "the document the field is in is gone";
  const address = frame.url();
  const at = URL.canParse(address) ? new URL(address) : undefined;
  // What a page writes into an empty frame has no address of its own.
  if (at?.protocol !== "https:" && at?.protocol !== "http:") return `the field is in a document that is not a page of a site (${redactUrl(address).slice(0, 80)})`;
  return at.origin === origin ? undefined : `the field is on ${at.origin}`;
}
