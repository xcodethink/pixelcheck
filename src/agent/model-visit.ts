/**
 * The check on a visit the agent's model wrote.
 *
 * The model reads the page, so a page can steer where it goes next. A visit
 * the model writes is checked like a tool's `url`: http and https only, and
 * no private, link-local or cloud metadata address unless the settings allow
 * it. It does not start a new chain for the network guard, so on this
 * machine it may only return to the scheme and port the run started on.
 *
 * Behind the network guard (an MCP tool call, and a run by default) its
 * proxy also judges every redirect and the address each name resolves to.
 * In a run without it there is no proxy: the visit's URL and the page the
 * browser is on when its navigation ends (also in a timeout) are checked
 * here, and nothing after that, not even a page that arrives after the
 * timeout. The page can still send the browser elsewhere with a meta
 * refresh or a script, and the requests it makes are not checked. The name
 * is looked up here and again by the browser, so a name whose DNS answer
 * changes in between is not caught either.
 */

import { classifyHost, reachesThisMachine } from "../core/net-guard/host-class.js";
import { assertSafeUrlResolved, UnsafeUrlError } from "../core/url-guard.js";

function onThisMachine(u: URL): boolean {
  const cls = classifyHost(u.hostname);
  return cls !== null && reachesThisMachine(cls);
}

function schemeAndPort(u: URL): string {
  return `${u.protocol}${u.port || (u.protocol === "https:" ? "443" : "80")}`;
}

/** Throws UnsafeUrlError when a model-written visit may not open `url`. */
export async function assertModelVisitAllowed(url: string, startUrl: string | undefined): Promise<void> {
  await assertSafeUrlResolved(url);
  const target = new URL(url);
  if (!onThisMachine(target)) return;

  let start: URL | undefined;
  try {
    start = startUrl ? new URL(startUrl) : undefined;
  } catch {
    start = undefined;
  }
  if (start && onThisMachine(start)) {
    if (schemeAndPort(start) === schemeAndPort(target)) return;
    throw new UnsafeUrlError(
      url,
      `a step the agent wrote may open only ${start.protocol}//${start.host} on this machine, where the run started.`,
    );
  }
  throw new UnsafeUrlError(url, "a step the agent wrote may not open this machine; the run did not start on it.");
}
