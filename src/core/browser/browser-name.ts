/**
 * The browsers a page can be opened in: Chromium unless a call names
 * another one, and what the others are asked for that only Chromium can do.
 *
 * Nothing here starts a browser (other-browsers.ts does), so the modules
 * that only have to tell them apart can import it.
 */
import type { Page } from "playwright";

import { settlesWithin } from "../call-scope.js";
import { resolveNetworkProfile } from "../network-profiles.js";

export const BROWSER_NAMES = ["chromium", "firefox", "webkit"] as const;
export type BrowserName = (typeof BROWSER_NAMES)[number];
/** The browsers that are not Chromium. */
export type OtherBrowser = Exclude<BrowserName, "chromium">;

export const OTHER_BROWSERS: readonly OtherBrowser[] = BROWSER_NAMES.filter((name) => name !== "chromium");

/** The names as they are written in a sentence. */
export const BROWSER_TITLE: Readonly<Record<BrowserName, string>> = { chromium: "Chromium", firefox: "Firefox", webkit: "WebKit" };

/** A call names a browser that is not one, or asks it for what it cannot do. */
export class BrowserArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserArgumentError";
  }
}

function isBrowserName(value: unknown): value is BrowserName {
  return (BROWSER_NAMES as readonly unknown[]).includes(value);
}

/** The browser a call names; undefined when it names none. Any other value is refused, not replaced by Chromium. */
export function checkBrowser(value: unknown): BrowserName | undefined {
  if (value === undefined || value === null) return undefined;
  if (isBrowserName(value)) return value;
  throw new BrowserArgumentError(`\`browser\` must be one of ${BROWSER_NAMES.join(", ")}. Leave it out for Chromium.`);
}

/** `browser` as a result has it: only when it is not Chromium, which every result without one is about. */
export function browserField(browser: BrowserName | undefined): { browser?: OtherBrowser } {
  return browser === undefined || browser === "chromium" ? {} : { browser };
}

/** The browser `page` is open in; Chromium when it cannot say, as a stand-in in a test. */
export function browserNameOf(page: Partial<Pick<Page, "context">>): BrowserName {
  try {
    const name = page.context?.().browser()?.browserType().name();
    return isBrowserName(name) ? name : "chromium";
  } catch {
    return "chromium";
  }
}

/**
 * What each browser calls a request that it, or the page, gave up, one that
 * became a download included. WebKit's words differ between systems.
 */
const ABORTED = /^(net::ERR_ABORTED|NS_BINDING_ABORTED|(Load request )?cancelled|Provisional navigation canceled\.|Frame load interrupted|Aborted: .+)$/i;

/** Whether a request with this error text was given up, by the page or the browser, rather than having failed. */
export function isAborted(errorText: string): boolean {
  return ABORTED.test(errorText);
}

/** How long a page gets to say which document it shows. */
const DOCUMENT_LIMIT_MS = 1_000;

/** What {@link errorPageOf} reads of a page; a stand-in in a test may lack some of it. */
type ShownPage = Partial<Pick<Page, "url" | "evaluate" | "context">>;

/** The address a document says it has when it is the browser's own page for one that did not load. */
export const ERROR_DOCUMENT = /^(chrome-error:|about:(neterror|certerror|httpsonlyerror)\b)/;

/**
 * The address of the browser's own page for one that did not load, when the
 * tab shows that. In Chromium it is the tab's address. In Firefox the tab
 * has the address that failed, and only the document says what it is and,
 * in `e`, why. WebKit shows none: the tab keeps the page it had.
 */
export async function errorPageOf(page: ShownPage): Promise<string | undefined> {
  const url = page.url?.() ?? "";
  if (url.startsWith("chrome-error:")) return url;
  if (!page.evaluate || browserNameOf(page) !== "firefox") return undefined;
  let shown = "";
  const reading = page.evaluate(() => document.documentURI).then((uri) => {
    shown = uri;
  });
  await settlesWithin(reading, DOCUMENT_LIMIT_MS);
  return ERROR_DOCUMENT.test(shown) ? shown : undefined;
}

/** What a call wants of its browser that not every browser can do. */
export interface BrowserUses {
  /** Steps in natural language. */
  naturalLanguage?: boolean;
  /** The speed its pages are to load at. */
  networkProfile?: string;
  /** A list of the only sites its tabs may go to. */
  sites?: boolean;
  /** A saved profile. */
  profile?: boolean;
}

/**
 * Refuse what `browser` cannot do, in one line that fits an error reply
 * whole (error-text.ts). Going on without it would report on
 * another page than the one asked for: one at full speed, say, as the page
 * on a slow phone.
 */
export function refuseUnsupported(browser: BrowserName | undefined, uses: BrowserUses): void {
  if (browser === undefined || browser === "chromium") return;
  const title = BROWSER_TITLE[browser];
  if (uses.naturalLanguage) {
    throw new BrowserArgumentError(
      `Natural-language steps work only in Chromium, not in ${title}. Nothing was run. ` +
        "Use click, fill, press and the other fixed steps, or leave out `browser`.",
    );
  }
  if (uses.networkProfile !== undefined && resolveNetworkProfile(uses.networkProfile)) {
    throw new BrowserArgumentError(
      `The persona's network speed (${uses.networkProfile}) can be imitated only in Chromium, not in ${title}. ` +
        'Pass network_profile: "none" for full speed, or leave out `browser`.',
    );
  }
  const setting = uses.profile ? "profile" : uses.sites ? "sites" : undefined;
  if (setting) {
    throw new BrowserArgumentError(
      `\`${setting}\` works only in Chromium: in ${title} not every page a tab goes to can be checked first. ` +
        `Leave out \`browser\`, or ${uses.profile ? "`profile` and `sites`" : "`sites`"}.`,
    );
  }
}
