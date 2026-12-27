/**
 * Redirects of a test's server. One that sends the browser to whatever an
 * address names is an open redirect, and code scanning reports it in a test
 * too; with these, the server answers only for the addresses a test gave it.
 */
const given = new Map<string, string>();

/** `url` as the value of a parameter in an address of the server. */
export function redirectTo(url: string): string {
  given.set(url, url);
  return encodeURIComponent(url);
}

/** Where the parameter `name` of the requested address `requested` leads, if a test gave that to {@link redirectTo}. */
export function redirectOf(requested: string | undefined, name = "to"): string | undefined {
  return given.get(new URL(requested ?? "/", "http://x").searchParams.get(name) ?? "");
}
