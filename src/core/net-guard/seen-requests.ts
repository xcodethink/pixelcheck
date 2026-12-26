/**
 * Who makes a run's requests to this machine, as the browser tells it.
 *
 * A page the user develops here often uses a second local server under
 * another name: a page at `localhost:3000` showing images from
 * `127.0.0.1:9000`, or sent on to `127.0.0.1:54321` to sign in. The proxy
 * alone cannot tell such a request from one a site elsewhere makes to a
 * service on this machine: it reads "cross-site" in both. An image, a link
 * or a redirect has no Origin to go by, and its Referer names the page that
 * asked even when a server elsewhere sent the request on to this machine.
 *
 * So for a run the browser's own account of each request is kept here for a
 * moment: the redirects behind it, and the Referer, which a page can leave
 * out but cannot make up. A request comes from here when every address on
 * its way was on this machine and so was the page that made it. A page that
 * leaves the Referer out (`Referrer-Policy: no-referrer`) is taken to be
 * here only while no page from elsewhere has been opened in the browser.
 */
import { createHash } from "node:crypto";
import type { BrowserContext, Page, Request } from "playwright";

/** One request as the browser reports it, before it is sent. */
export interface BrowserRequest {
  method: string;
  url: string;
  /** The page or stylesheet that asked, when the request says. */
  referer?: string;
  /** The addresses that redirected to this one, oldest first. */
  earlier: readonly string[];
  /** The page it loads: into the tab itself, or into a frame. */
  page?: "tab" | "frame";
}

/** How long to wait for the browser's account of a request that has already reached the proxy. */
const WAIT_MS = 1_000;
/** Requests that never reach the proxy (answered from the cache) stay until this many others have come. */
const MAX_KEPT = 1_000;
/** So many hosts are not all on this machine. */
const MAX_PAGE_HOSTS = 100;

export class SeenRequests {
  /** Not yet asked about, by method and address, or by host and port for a tunnel. */
  private readonly seen = new Map<string, BrowserRequest[]>();
  private readonly waiting = new Map<string, Set<() => void>>();
  /** The https and wss hosts, with their port, that pages here called since the last {@link forgetTunnels}. */
  private readonly tunnels = new Set<string>();
  /** The hosts of the pages asked for so far. Whether one is here is known only once the proxy has looked it up. */
  private readonly pageHosts = new Set<string>();

  /** `isHere` says whether a page at this host was served from this machine. */
  constructor(private readonly isHere: (host: string) => boolean) {}

  note(request: BrowserRequest): void {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return;
    }
    const secure = url.protocol === "https:" || url.protocol === "wss:";
    if (!secure && url.protocol !== "http:") return;
    if (request.page && this.pageHosts.size < MAX_PAGE_HOSTS) this.pageHosts.add(url.hostname);
    if (secure) {
      if (!this.fromHere(request, "")) return;
      const key = tunnelKey(url.hostname, Number(url.port || 443));
      this.tunnels.add(key);
      this.wake(key);
      return;
    }
    const key = requestKey(request.method, url);
    const list = this.seen.get(key) ?? [];
    list.push(request);
    this.seen.set(key, list);
    if (this.seen.size > MAX_KEPT) this.seen.delete(this.seen.keys().next().value!);
    this.wake(key);
  }

  /**
   * Whether a page on this machine makes this plain request. `site` is its
   * Sec-Fetch-Site header, empty when it has none.
   */
  async asksFor(method: string, url: URL, site: string): Promise<boolean> {
    const key = requestKey(method, url);
    if (!this.seen.has(key)) await this.arrival(key);
    const list = this.seen.get(key);
    if (!list) return false;
    // Of several under this address, one from elsewhere counts first.
    const elsewhere = list.findIndex((r) => !this.fromHere(r, site));
    const [taken] = list.splice(Math.max(elsewhere, 0), 1);
    if (list.length === 0) this.seen.delete(key);
    return this.fromHere(taken!, site);
  }

  /** Whether a page on this machine has called this host over https or wss. What a tunnel carries cannot be read, so it stays open to the unit's other pages. */
  async opensTunnel(host: string, port: number): Promise<boolean> {
    const key = tunnelKey(host, port);
    if (!this.tunnels.has(key)) await this.arrival(key);
    return this.tunnels.has(key);
  }

  forgetTunnels(): void {
    this.tunnels.clear();
  }

  private fromHere({ referer, earlier, page }: BrowserRequest, site: string): boolean {
    if (!earlier.every((u) => this.isHereUrl(u))) return false;
    // No page made it: the run opened an address, which counts only when a
    // server here sent it on. The guard let the first address through.
    if (site === "none") return earlier.length > 0;
    if (referer !== undefined) return this.isHereUrl(referer);
    if (this.pageHosts.size >= MAX_PAGE_HOSTS || [...this.pageHosts].some((h) => !this.isHere(h))) return false;
    // Opening an address nobody wrote looks the same as following a link
    // from a page that sends no Referer, unless Fetch Metadata tells them apart.
    return page !== "tab" || earlier.length > 0 || site !== "";
  }

  private isHereUrl(url: string): boolean {
    try {
      return this.isHere(new URL(url).hostname);
    } catch {
      return false;
    }
  }

  private wake(key: string): void {
    for (const go of this.waiting.get(key) ?? []) go();
  }

  /** Resolves when the browser reports a request under `key`, or after {@link WAIT_MS}. */
  private arrival(key: string): Promise<void> {
    return new Promise((resolve) => {
      const waiters = this.waiting.get(key) ?? new Set();
      this.waiting.set(key, waiters);
      const go = (): void => {
        clearTimeout(timer);
        waiters.delete(go);
        if (waiters.size === 0) this.waiting.delete(key);
        resolve();
      };
      const timer = setTimeout(go, WAIT_MS);
      waiters.add(go);
    });
  }
}

function tunnelKey(host: string, port: number): string {
  return `${host.toLowerCase()}:${port}`;
}

/** Without the fragment, which is not sent; a long address by its hash, since a page chooses it. */
function requestKey(method: string, url: URL): string {
  const address = url.href.slice(0, url.href.length - url.hash.length);
  return `${method} ${address.length <= 300 ? address : createHash("sha256").update(address).digest("hex")}`;
}

function inFrame(request: Request): boolean {
  try {
    return request.frame().parentFrame() !== null;
  } catch {
    // The page it opens is not there yet, so it is a tab's.
    return false;
  }
}

/** Tell `seen` about every request of `context`. */
export function watchRequests(context: BrowserContext, seen: SeenRequests): void {
  context.on("request", (request) => {
    const earlier: string[] = [];
    for (let r = request.redirectedFrom(); r; r = r.redirectedFrom()) earlier.unshift(r.url());
    const { referer } = request.headers();
    seen.note({
      method: request.method(),
      url: request.url(),
      ...(referer ? { referer } : {}),
      earlier,
      ...(request.isNavigationRequest() ? { page: inFrame(request) ? "frame" : "tab" } : {}),
    });
  });
  // A WebSocket is not reported as a request. A plain one says who opens it
  // by its Origin; a wss one is inside a tunnel.
  const watchSockets = (page: Page): void => {
    page.on("websocket", (ws) => seen.note({ method: "GET", url: ws.url(), earlier: [] }));
  };
  context.pages().forEach(watchSockets);
  context.on("page", watchSockets);
}
