/**
 * How a session is named, and the settings it is opened with.
 *
 * All but the viewport are fixed when the browser opens. A later call that
 * asks for another value is refused instead of being given the session as it
 * is: a page read in the wrong language looks like a finding about the page.
 */
import { browserField, type BrowserName, type OtherBrowser } from "../browser/browser-name.js";
import { SessionArgumentError } from "./errors.js";

export interface Viewport {
  width: number;
  height: number;
}

/** What a persona gives a session; each of these the call can also set itself. */
export interface SessionPersona {
  id: string;
  locale?: string;
  timezone?: string;
  viewport?: Viewport;
  userAgent?: string;
  /** The speed its pages load at (`slow-3g`, `3g`, ...). */
  networkProfile?: string;
}

/** The settings a call gives. Leave out what the call did not say. */
export interface SessionOptions {
  locale?: string;
  timezone?: string;
  persona?: SessionPersona;
  /** Without a window unless false. */
  headless?: boolean;
  browser?: BrowserName;
  /** Keep cookies and sign-ins under this name. Without one they are deleted with the session. */
  profile?: string;
  /** The only sites its pages may go to, as `checkSites` returns them. A session with a profile has to have them. */
  sites?: string[];
}

/** The settings a session runs with. */
export interface SessionSettings {
  locale: string;
  timezone: string;
  headless: boolean;
  /** Absent for Chromium. */
  browser?: OtherBrowser;
  persona?: string;
  profile?: string;
  sites?: string[];
  userAgent?: string;
  networkProfile?: string;
  viewport: Viewport;
}

const DEFAULT_LOCALE = "en-US";
const DEFAULT_TIMEZONE = "UTC";
const DEFAULT_VIEWPORT: Viewport = { width: 1280, height: 800 };

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isUsableName(name: string): boolean {
  return NAME.test(name);
}

/** Refuse a name that is not usable. Profile names follow the same rule, since they become a folder name. */
export function checkName(what: "session" | "profile", name: string): void {
  if (isUsableName(name)) return;
  const shown = JSON.stringify(name.length > 60 ? `${name.slice(0, 59)}…` : name);
  throw new SessionArgumentError(
    `${shown} is not a usable ${what} name. Use up to 32 lowercase letters, digits, "-" and "_", starting with a letter or a digit.`,
  );
}

/**
 * `locale` in its usual spelling. A browser started with one it does not
 * know would run in another language without a word.
 */
export function checkLocale(locale: string): string {
  try {
    return Intl.getCanonicalLocales(locale)[0]!;
  } catch {
    throw new SessionArgumentError(`${JSON.stringify(locale.slice(0, 60))} is not a language tag. Use one such as en-US, vi-VN or zh-CN.`);
  }
}

/** Refuse a time zone the browser would not know. */
export function checkTimezone(timezone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return timezone;
  } catch {
    throw new SessionArgumentError(`${JSON.stringify(timezone.slice(0, 60))} is not a time zone name. Use one such as Asia/Ho_Chi_Minh, Europe/Berlin or UTC.`);
  }
}

/** Two names for one zone (Asia/Saigon, Asia/Ho_Chi_Minh) are the same setting, and so are the same sites in another order. */
function sameSetting(key: string, a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return [...a].sort().join(" ") === [...b].sort().join(" ");
  if (key !== "timezone" || typeof a !== "string" || typeof b !== "string") return false;
  const zone = (name: string): string => new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  return zone(a) === zone(b);
}

/** `given` completed with the persona's values, then the defaults. */
export function settingsFor(given: SessionOptions): SessionSettings {
  const { persona } = given;
  return {
    locale: given.locale ?? persona?.locale ?? DEFAULT_LOCALE,
    timezone: given.timezone ?? persona?.timezone ?? DEFAULT_TIMEZONE,
    headless: given.headless ?? true,
    ...browserField(given.browser),
    ...(persona ? { persona: persona.id } : {}),
    ...(given.profile !== undefined ? { profile: given.profile } : {}),
    ...(given.sites !== undefined ? { sites: given.sites } : {}),
    ...(persona?.userAgent ? { userAgent: persona.userAgent } : {}),
    ...(persona?.networkProfile ? { networkProfile: persona.networkProfile } : {}),
    viewport: persona?.viewport ?? DEFAULT_VIEWPORT,
  };
}

/** Refuse `given` when it asks for something else than the session `name` was opened with. */
export function checkUnchanged(name: string, now: SessionSettings, given: SessionOptions): void {
  const asked: Record<string, string | boolean | string[] | undefined> = {
    locale: given.locale,
    timezone: given.timezone,
    persona: given.persona?.id,
    headless: given.headless,
    browser: given.browser,
    profile: given.profile,
    sites: given.sites,
  };
  const current: Record<string, string | boolean | string[] | undefined> = { browser: "chromium", ...now, viewport: undefined };
  for (const [key, value] of Object.entries(asked)) {
    if (value === undefined || sameSetting(key, value, current[key])) continue;
    const has = current[key] === undefined ? `no ${key}` : `${key} ${JSON.stringify(current[key])}`;
    throw new SessionArgumentError(
      `Session ${name} was opened with ${has}, and that cannot change while it is open. ` +
        `For ${key} ${JSON.stringify(value)}, use another session name, or close ${name} first.`,
    );
  }
}

/**
 * Refuse a session that would keep sign-ins and go anywhere. The list is
 * asked for each time a browser opens on the profile, so that the call that
 * uses a sign-in says where it may be used.
 */
export function checkHasSites(settings: SessionSettings): void {
  if (settings.profile === undefined || settings.sites !== undefined) return;
  throw new SessionArgumentError(
    "`profile` needs `sites` as well: the sites a browser with saved sign-ins may open, such as " +
      '["shop.example.com"]. A site it goes to in order to sign in has to be among them.',
  );
}
