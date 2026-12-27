/**
 * Which pages WebKit opens behind the network guard.
 *
 * A browser sends its requests through the guard's proxy because it is told
 * to. WebKit makes an exception for some to this machine that no setting
 * takes back. So behind the guard it opens only pages of this machine, which
 * may ask its servers for things in any case, and those of hosts the user has
 * named in PIXELCHECK_ALLOW_HOSTS. What such a page loads is not limited here.
 *
 * Any other address is refused before the browser starts. A page that goes
 * elsewhere by itself is stopped before the request is sent. The browser does
 * not ask about a redirect, so a page that one leads to is left as soon as it
 * opens (navigation.ts).
 */
import type { BrowserContext, Page, Request } from "playwright";

import { BrowserArgumentError, browserNameOf } from "../browser/browser-name.js";
import { isExplicitLoopback, isLocalhostName } from "./host-class.js";
import { followPage } from "./navigation.js";
import { PageSites } from "./page-sites.js";
import { hostAllowed, type HostRule, type NetGuardPolicy } from "./policy.js";
import { currentNetGuard, runInNetGuardScope, type NetGuardScope } from "./scope.js";

const OPENS = "WebKit opens only pages on localhost and on hosts in PIXELCHECK_ALLOW_HOSTS";
const WHY = "its network guard has a gap that cannot be closed (SECURITY.md)";

export class LocalPages extends PageSites {
  readonly names: readonly string[];
  readonly list = `${OPENS}: ${WHY}.`;
  readonly another = "a site that WebKit does not open";
  readonly refusal = "WebKit does not open";
  readonly missedByPerson =
    "Meanwhile the window was kept from a site that WebKit does not open. " +
    "If the person needed it, such as for a sign-in, close the session and open it again without `browser`, in Chromium.";
  private readonly hosts: readonly HostRule[];

  constructor({ allowHosts }: Pick<NetGuardPolicy, "allowHosts">) {
    super();
    this.hosts = allowHosts;
    this.names = ["localhost", ...allowHosts.map(({ host, port }) => (port === undefined ? host : `${host}:${port}`))];
  }

  cannotOpen(): string {
    return `${OPENS}.`;
  }

  advice(place: string): string {
    return `To open ${place}, add its host to PIXELCHECK_ALLOW_HOSTS in the PixelCheck MCP server's environment and restart it, or leave out \`browser\` to use Chromium.`;
  }

  protected allowsHost(host: string, port: number): boolean {
    return isExplicitLoopback(host) || isLocalhostName(host) || hostAllowed(this.hosts, host, port);
  }
}

/** Refuse a call that is to open `url` in WebKit when that is not one of its pages. Outside a call WebKit opens any. */
export function refuseNotLocal(url: string): void {
  const scope = currentNetGuard();
  if (!scope || new LocalPages(scope.policy).allows(url)) return;
  // One line that fits an error reply whole (error-text.ts).
  throw new BrowserArgumentError(`${OPENS}: ${WHY}. Add the host there, or leave out \`browser\`.`);
}

/**
 * WebRTC and WebTransport send UDP, which goes past the guard's proxy. The
 * browser is started without them (other-browsers.ts), workers included, by
 * a setting that is Playwright's own; this holds for pages without it too.
 */
function withoutUdp(): void {
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) Reflect.deleteProperty(globalThis, name);
}

/** Hold a new context to those pages when it is WebKit's and the call has a network guard. */
export async function keepWebKitLocal(context: BrowserContext): Promise<void> {
  const scope = currentNetGuard();
  if (!scope || browserNameOf({ context: () => context }) !== "webkit") return;
  scope.sites ??= new LocalPages(scope.policy);
  for (const proxy of scope.proxies) proxy.resetWhenCut();
  await context.addInitScript(withoutUdp);
  await keepTabsTo(context, scope, scope.sites);
}

/** Stop every tab that is about to go to another site, before anything is sent, and leave one that a redirect took there. */
async function keepTabsTo(context: BrowserContext, scope: NetGuardScope, sites: PageSites): Promise<void> {
  // A tab whose first address was stopped opens all the same, with nothing in it.
  let empty = 0;
  context.on("page", (page: Page) => {
    runInNetGuardScope(scope, () => followPage(page, true));
    if (empty === 0 || page.url() !== "") return;
    empty--;
    void page.close().catch(() => undefined);
  });
  await context.route(
    (url) => !sites.allows(url.href),
    async (route, request) => {
      const tab = tabOf(request);
      if (!tab) return route.fallback();
      sites.refuse({ url: request.url(), newTab: tab === "new" });
      if (tab === "new") empty++;
      return route.abort("aborted");
    },
  );
}

/** Whether `request` is for the page of a tab, and not of a frame in one. A new tab has no frame yet when it asks. */
function tabOf(request: Request): "open" | "new" | undefined {
  if (!request.isNavigationRequest()) return undefined;
  try {
    return request.frame().parentFrame() === null ? "open" : undefined;
  } catch {
    return "new";
  }
}
