/**
 * Whether the sign-in of a session with a saved profile is on disk yet.
 *
 * Chromium keeps new cookies in memory for up to 30 seconds before it writes
 * them, and what a page puts in localStorage for up to a minute, longer when
 * it is much ({@link StorageWrites}). A browser that is killed before that
 * has lost them; one that is closed writes everything first. So the reply of
 * a call says when a change is not on disk yet, and a later one when it is.
 *
 * Cookies without an expiry date are never kept: Chromium drops them when it
 * closes, and PixelCheck does not store them another way.
 *
 * Only what belongs to the session's own sites counts: the cookies of the
 * trackers on a page change all the time.
 */
import { createHash } from "node:crypto";
import type { BrowserContext, Cookie, Page } from "playwright";

import type { SessionNotice } from "./errors.js";
import type { SiteScope } from "./site-scope.js";

/** How long after a change its cookie is on disk: Chromium's 30 s, and the time the write takes. */
const COOKIES_WRITTEN_MS = 32_000;
/** What is added for the write itself to the moment localStorage is due. */
const WRITE_TAKES_MS = 2_000;
/** A change this shortly before a write is taken to have missed it: news of the first change can have come late. */
const MAY_HAVE_MISSED_MS = 1_000;

/** One change a page made to its localStorage. */
export interface StorageChange {
  origin: string;
  /** The key that was set or removed; undefined when all were removed. */
  key: string | undefined;
  /** How much was written, in bytes. */
  bytes: number;
}

/**
 * When Chromium writes the localStorage of one site. A change starts a batch
 * that is written 5 s later; but counted from the start there is at most one
 * write a minute, and no more than 10 MB an hour, so that a token stored a
 * few seconds after the page's first write stays in memory for most of a
 * minute.
 */
class StorageWrites {
  private readonly batch = new Map<string | undefined, number>();
  private due = 0;
  private writes = 0;
  private bytes = 0;

  constructor(private readonly start: number) {}

  /** Returns when the batch this change is in is written. */
  changed({ key, bytes }: StorageChange, now: number): number {
    if (this.batch.size > 0 && now > this.due - MAY_HAVE_MISSED_MS) {
      this.writes++;
      for (const size of this.batch.values()) this.bytes += size;
      this.batch.clear();
    }
    if (this.batch.size === 0) {
      const paced = Math.max(this.writes * 60_000, (this.bytes / (10 * 1024 * 1024)) * 3_600_000);
      this.due = Math.max(now + 5_000, this.start + paced);
    }
    this.batch.set(key, bytes);
    return this.due;
  }
}

const keyOf = (c: Cookie): string => JSON.stringify([c.domain, c.path, c.name]);

/** The cookies as one hash, so that no value is kept. */
function fingerprint(cookies: Cookie[]): string {
  const lines = cookies.map((c) => `${keyOf(c)} ${c.expires} ${c.value}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export class SavedLogin {
  private last = fingerprint([]);
  /** When all changes so far are on disk; undefined when nothing has changed since the last reply that said so. */
  private writtenAt: number | undefined;
  private readonly storage = new Map<string, StorageWrites>();
  /** The cookies without an expiry date that a reply has counted. */
  private readonly told = new Set<string>();

  constructor(
    private readonly profile: string,
    private readonly sites: SiteScope,
    private readonly now: () => number = () => performance.now(),
  ) {}

  /** What the profile had when its browser started. */
  begin(cookies: Cookie[]): void {
    this.last = fingerprint(this.own(cookies));
  }

  /** A page has changed its localStorage. */
  storageChanged(change: StorageChange): void {
    const { origin } = change;
    if (!this.sites.allows(origin)) return;
    let writes = this.storage.get(origin);
    if (!writes) this.storage.set(origin, (writes = new StorageWrites(this.now())));
    this.writtenBy(writes.changed(change, this.now()) + WRITE_TAKES_MS);
  }

  /** How long until all changes are on disk; 0 when they are. */
  get notWrittenMs(): number {
    return this.writtenAt === undefined ? 0 : Math.max(0, this.writtenAt - this.now());
  }

  /** What the reply of a call has to say, from the cookies the browser has at its end. */
  afterCall(cookies: Cookie[]): SessionNotice[] {
    const own = this.own(cookies);
    const current = fingerprint(own);
    // It can have changed earlier, never later, so this waits long enough.
    if (current !== this.last) this.writtenBy(this.now() + COOKIES_WRITTEN_MS);
    this.last = current;
    return [...this.written(), ...this.notKept(own)];
  }

  private own(cookies: Cookie[]): Cookie[] {
    return cookies.filter((c) => this.sites.getsCookiesOf(c.domain));
  }

  private writtenBy(at: number): void {
    this.writtenAt = Math.max(this.writtenAt ?? 0, at);
  }

  private written(): SessionNotice[] {
    if (this.writtenAt === undefined) return [];
    const seconds = Math.ceil(this.notWrittenMs / 1000);
    if (seconds > 0) {
      return [
        {
          code: "login_not_saved_yet",
          text:
            `Cookies or page storage changed, and the browser has not written them to the profile ${this.profile} yet. ` +
            `They are saved in about ${seconds} s, or at once when the session is closed.`,
        },
      ];
    }
    this.writtenAt = undefined;
    return [{ code: "login_saved", text: `The changed cookies and page storage are saved in the profile ${this.profile}.` }];
  }

  private notKept(cookies: Cookie[]): SessionNotice[] {
    const lost = cookies.filter((c) => c.expires === -1);
    if (lost.every((c) => this.told.has(keyOf(c)))) return [];
    for (const c of lost) this.told.add(keyOf(c));
    const one = lost.length === 1;
    return [
      {
        code: "login_not_kept",
        text:
          `${lost.length} ${one ? "cookie has" : "cookies have"} no expiry date, so ${one ? "it is" : "they are"} not saved and ${one ? "is" : "are"} gone ` +
          "when this browser closes. If the site signs in with such a cookie, it asks to sign in again after that.",
      },
    ];
  }
}

/**
 * Tell `changed` of every change the documents in `page` make to their
 * localStorage, from now until it closes. The browser reports them, so a page
 * that is busy or stuck does not hold a call up.
 */
export async function watchStorage(context: BrowserContext, page: Page, changed: (change: StorageChange) => void): Promise<void> {
  const cdp = await context.newCDPSession(page);
  const tell = (event: { storageId: { securityOrigin?: string; storageKey?: string; isLocalStorage: boolean }; key?: string; newValue?: string }): void => {
    const { securityOrigin, storageKey, isLocalStorage } = event.storageId;
    // sessionStorage is not kept when the browser closes, saved profile or not.
    if (!isLocalStorage) return;
    const { key, newValue = "" } = event;
    const text = `${key ?? ""}${newValue}`;
    // Chromium stores a text of Latin-1 characters in one byte each, any other in two.
    const bytes = text.length * (/[\u0100-\uffff]/.test(text) ? 2 : 1);
    changed({ origin: securityOrigin ?? storageKey?.split("^")[0] ?? "", key, bytes });
  };
  cdp.on("DOMStorage.domStorageItemAdded", tell);
  cdp.on("DOMStorage.domStorageItemUpdated", tell);
  cdp.on("DOMStorage.domStorageItemRemoved", tell);
  cdp.on("DOMStorage.domStorageItemsCleared", tell);
  await cdp.send("DOMStorage.enable");
}
