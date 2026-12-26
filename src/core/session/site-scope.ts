/**
 * The sites a session's pages may go to.
 *
 * With `sites`, the tabs of a session open only these, whoever sends them
 * somewhere: the call, a link, a script, a form, a redirect, or a new tab
 * the page opens. The browser asks before it requests a page, for every tab,
 * and for another site the request is cancelled: the tab keeps the page it
 * has, and a new tab is closed again. It does not ask for a page it had
 * fetched ahead; that one is left as soon as it opens (navigation.ts in the
 * network guard).
 *
 * What a page loads is not limited: images, scripts, frames and its own
 * requests go where they go without a list, behind the network guard, which
 * applies to pages as well.
 */
import { isIP } from "node:net";
import type { BrowserContext, CDPSession } from "playwright";

import { parseHostRule, type HostRule } from "../net-guard/policy.js";
import { SessionArgumentError } from "./errors.js";

/** The most sites one session can have. */
export const MAX_SITES = 20;
/** How many refused places are kept for a reply. */
const MAX_REFUSED = 10;

interface SiteRule extends HostRule {
  /** Written `*.host`: the names under it too. */
  subdomains: boolean;
}

function parseSite(entry: string): SiteRule | null {
  const text = entry.trim();
  const subdomains = text.startsWith("*.");
  const rule = parseHostRule(subdomains ? text.slice(2) : text);
  if (!rule || rule.host.includes("*")) return null;
  // An address has no subdomains, and `*.com` is no site.
  if (subdomains && (isIP(rule.host.replace(/^\[|\]$/g, "")) !== 0 || !/\.|^localhost$/.test(rule.host))) return null;
  return { ...rule, subdomains };
}

const written = (r: SiteRule): string => `${r.subdomains ? "*." : ""}${r.host}${r.port === undefined ? "" : `:${r.port}`}`;

/** The sites a call gives, each once and in one spelling. Refuses a list that cannot be used. */
export function checkSites(given: unknown): string[] {
  if (!Array.isArray(given) || given.length === 0 || given.length > MAX_SITES) {
    throw new SessionArgumentError(`\`sites\` must be a list of 1 to ${MAX_SITES} sites, such as ["shop.example.com", "localhost:3000"].`);
  }
  const sites = given.map((entry: unknown) => {
    const rule = typeof entry === "string" ? parseSite(entry) : null;
    if (rule) return written(rule);
    const shown = JSON.stringify(entry) ?? String(entry);
    throw new SessionArgumentError(
      `${shown.length > 80 ? `${shown.slice(0, 79)}…` : shown} in \`sites\` is not a site. Write a host name without https:// or a path, ` +
        "with its port if only that one is meant: shop.example.com, localhost:3000, or *.example.com for example.com and every name under it.",
    );
  });
  return [...new Set(sites)];
}

/** A navigation that was stopped, for the reply. */
export interface RefusedSite {
  url: string;
  /** It was the first address of a tab the page opened. */
  newTab: boolean;
  /** It did open, and was left. */
  opened?: boolean;
}

/** The list of one session, and what was refused by it that no reply has said yet. */
export class SiteScope {
  private readonly rules: SiteRule[];
  private readonly untold = new Map<string, RefusedSite>();
  private readonly told = new Set<string>();

  /** `sites` as {@link checkSites} returns them. */
  constructor(readonly sites: readonly string[]) {
    this.rules = sites.map((s) => parseSite(s)!);
  }

  /** Whether a tab may show `url`. An empty tab, and what a page writes into one, belong to no site. */
  allows(url: string): boolean {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    // Made by the page at the address inside it.
    if (u.protocol === "blob:") return u.pathname.startsWith("null/") || this.allows(u.pathname);
    if (u.protocol !== "http:" && u.protocol !== "https:") return true;
    const host = u.hostname.replace(/\.+$/, "");
    const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
    return this.rules.some((r) => (r.port === undefined || r.port === port) && (r.host === host || (r.subdomains && host.endsWith(`.${r.host}`))));
  }

  /** Whether a cookie of `domain` is sent to one of the sites. */
  getsCookiesOf(domain: string): boolean {
    const d = domain.replace(/^\./, "").toLowerCase();
    return this.rules.some((r) => r.host === d || r.host.endsWith(`.${d}`) || (r.subdomains && d.endsWith(`.${r.host}`)));
  }

  /** A navigation was stopped, or the page it had opened was left. */
  refuse(refused: RefusedSite): void {
    const { url, opened } = refused;
    // That a tab is empty now is told even after the attempt was.
    if (opened || (!this.told.has(url) && this.untold.size < MAX_REFUSED)) this.untold.set(url, refused);
  }

  /** The call's error says that `url` was refused, so that no notice has to. */
  tell(url: string): void {
    this.untold.delete(url);
    this.told.add(url);
  }

  /** A new call begins: what the last one was told is new again. */
  beginCall(): void {
    this.told.clear();
  }

  /** What was refused and not told, once. */
  takeUntold(): RefusedSite[] {
    const refused = [...this.untold.values()];
    this.untold.clear();
    return refused;
  }
}

/**
 * Hold every tab of the browser to `scope`, from now until it closes. The
 * browser itself is asked, not its pages: a page cannot opt out, and the
 * first address of a new tab is asked for as well. Fails when the browser
 * cannot do it; it must not be used then.
 */
export async function keepToSites(context: BrowserContext, scope: SiteScope): Promise<void> {
  const cdp = await context.browser()!.newBrowserCDPSession();
  cdp.on("Fetch.requestPaused", (paused) => {
    // The one way this fails is that the browser, or the tab, has gone.
    decide(cdp, scope, paused).catch(() => undefined);
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] });
}

async function decide(
  cdp: CDPSession,
  scope: SiteScope,
  { requestId, frameId, request }: { requestId: string; frameId: string; request: { url: string } },
): Promise<void> {
  // A document can also be a frame's, which is part of what the page loads.
  const tab = scope.allows(request.url) ? undefined : await tabOf(cdp, frameId);
  if (!tab) {
    await cdp.send("Fetch.continueRequest", { requestId });
    return;
  }
  // A tab that never had a page is one the page has just opened.
  const newTab = tab.url === "" && tab.openerId !== undefined;
  scope.refuse({ url: request.url, newTab });
  await cdp.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
  if (newTab) await cdp.send("Target.closeTarget", { targetId: frameId });
}

/** The tab whose page is the frame `frameId`; undefined for a frame inside a page. */
async function tabOf(cdp: CDPSession, frameId: string): Promise<{ url: string; openerId?: string } | undefined> {
  try {
    const { targetInfo } = await cdp.send("Target.getTargetInfo", { targetId: frameId });
    return targetInfo.type === "iframe" ? undefined : targetInfo;
  } catch {
    // Only pages, and frames in a process of their own, are targets.
    return undefined;
  }
}
