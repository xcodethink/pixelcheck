/**
 * What the guard's proxy asks of a browser that has not shown it its login
 * yet. Chromium answers that by itself and reports the request once. Firefox
 * reports the first try as a request of its own, answered 407, and then the
 * same request again.
 */
import type { Response } from "playwright";

/** The value of the proxy's `proxy-authenticate` header. */
export const PROXY_CHALLENGE = 'Basic realm="pixelcheck"';

/** Whether `response` is no answer to the page's request but that question. */
export function isProxyChallenge(response: Pick<Response, "status" | "headers">): boolean {
  return response.status() === 407 && response.headers()["proxy-authenticate"] === PROXY_CHALLENGE;
}
