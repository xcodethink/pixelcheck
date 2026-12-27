/**
 * Which site a secret belongs to: one origin, that is protocol, host and
 * port.
 */
import { isExplicitLoopback } from "../net-guard/host-class.js";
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
