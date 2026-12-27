/**
 * The only sites the pages of a guard scope may show, and what was refused
 * because of that.
 *
 * Two things set such a limit: a browser session's `sites`
 * (src/core/session/site-scope.ts), and WebKit, which opens only pages of
 * this machine and of hosts the user has named (local-pages.ts). Each has a
 * way of its own to stop a page that goes elsewhere; navigation.ts tells the
 * call, in the words given here.
 */

/** A navigation that was stopped, for the reply. */
export interface RefusedSite {
  url: string;
  /** It was the first address of a tab the page opened. */
  newTab: boolean;
  /** It did open, and was left. */
  opened?: boolean;
}

/** How many refused places are kept for a reply. */
const MAX_REFUSED = 10;

export abstract class PageSites {
  private readonly untold = new Map<string, RefusedSite>();
  private readonly told = new Set<string>();

  /** The sites, as they are listed for a person. */
  abstract readonly names: readonly string[];
  /** The same as a sentence. */
  abstract readonly list: string;
  /** Any other site, in the middle of a sentence. */
  abstract readonly another: string;
  /** What is wrong with a place that is not on one of them, after "which". */
  abstract readonly refusal: string;
  /** For the caller, when a person who had the browser was kept from another site. */
  abstract readonly missedByPerson: string;

  /** Why `place`, which the call asked for, was not opened. */
  abstract cannotOpen(place: string): string;
  /** What to do when the task needs `place`. */
  abstract advice(place: string): string;

  protected abstract allowsHost(host: string, port: number): boolean;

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
    return this.allowsHost(u.hostname.replace(/\.+$/, ""), u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80);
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
