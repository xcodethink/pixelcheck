/**
 * How `see` and `act` choose the browser they work in: one of their own that
 * is closed with the call, or the one a `session` keeps open.
 *
 * Without `session` nothing here changes what a call does, but for
 * `locale` and `timezone`, which both kinds of call take.
 *
 * In a session the page may be there already, so `url` can be left out, and
 * `see` does not use the result cache: what is cached is another browser's
 * page. What the session has to say (its browser had gone, its tab was
 * replaced) follows the result, each as `<code>: <text>`.
 */
import { openPageInSession, type OpenedPage, type OpenPageConfig } from "../core/browser/open-page.js";
import type { SeePersonaHints } from "../core/primitives/see.js";
import {
  browserSessions,
  checkLocale,
  checkTimezone,
  SessionArgumentError,
  type SessionLease,
  type SessionNotice,
  type SessionOptions,
} from "../core/session/index.js";
import { redactUrl } from "../core/url-redaction.js";
import { FULL_SPEED, lookUpPersona, personaArg, requireString } from "./helpers.js";
import type { ToolContent, ToolResult } from "./result.js";
import { withNotice } from "./startup.js";

/** The input-schema entries `see` and `act` share. */
export const SESSION_ARGS = {
  session: {
    type: "string",
    description:
      "Name of a browser that stays open for later calls (a-z, 0-9, - and _). The first call opens it; the next one that names it finds the page, cookies and sign-ins as they were left. persona, locale, timezone and headless stay as the first call set them. Closed after 30 minutes unused.",
  },
  locale: {
    type: "string",
    description: "Such as vi-VN. Overrides the persona's.",
  },
  timezone: {
    type: "string",
    description: "Such as Asia/Ho_Chi_Minh. Overrides the persona's.",
  },
} as const;

/** The session a call names; undefined when it names none. */
export function sessionArg(args: Record<string, unknown>): string | undefined {
  const { session } = args;
  if (session === undefined || session === null) return undefined;
  if (typeof session !== "string") throw new SessionArgumentError("`session` must be a string: the name of the session.");
  return session;
}

/**
 * The address a call opens, checked. Only a call in a session can leave it
 * out, to go on with the page that is open there: then undefined.
 */
export async function urlArg(args: Record<string, unknown>): Promise<string | undefined> {
  const { url } = args;
  if ((url === undefined || url === null) && sessionArg(args) !== undefined) return undefined;
  const given = requireString(url, "url");
  const { assertSafeUrlResolved } = await import("../core/url-guard.js");
  await assertSafeUrlResolved(given);
  return given;
}

/** Where `see` or `act` works, as the part of its options that says so. */
export interface CallPlace {
  url: string;
  persona?: SeePersonaHints;
  headless?: boolean;
  viewport?: { width: number; height: number };
  /** Set in a session. */
  _open?: (cfg: OpenPageConfig) => Promise<OpenedPage>;
}

/** The parts of a `see` or `act` result that a session can change. */
interface CallResult {
  status: "ok" | "error";
  error?: string;
  error_code?: string;
}

export interface PlacedCall<R> {
  result: R;
  /** What the reply has to say about the session. */
  notices: string[];
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function viewportArg(args: Record<string, unknown>): { width: number; height: number } | undefined {
  const { viewport_width: width, viewport_height: height } = args;
  return typeof width === "number" && typeof height === "number" && width && height ? { width, height } : undefined;
}

/** Run one call of `tool` in the browser its arguments ask for. `url` is what {@link urlArg} returned. */
export async function runInPlace<R extends CallResult>(
  tool: "see" | "act",
  args: Record<string, unknown>,
  url: string | undefined,
  run: (place: CallPlace) => Promise<R>,
): Promise<PlacedCall<R>> {
  const session = sessionArg(args);
  const headless = typeof args.headless === "boolean" ? args.headless : undefined;
  const viewport = viewportArg(args);
  const locale = stringArg(args.locale);
  const timezone = stringArg(args.timezone);
  const own = {
    ...(locale !== undefined ? { locale: checkLocale(locale) } : {}),
    ...(timezone !== undefined ? { timezone: checkTimezone(timezone) } : {}),
  };
  const { hints, ...missing } = await lookUpPersona(personaArg(args), args.network_profile);

  if (session === undefined) {
    const persona = hints || Object.keys(own).length > 0 ? { ...hints, ...own } : undefined;
    const result = await run({ url: requireString(url, "url"), persona, headless, ...(viewport ? { viewport } : {}) });
    return { result, notices: [] };
  }

  // The persona is fixed for as long as the session is open, so a session
  // is not opened with another one than the call asked for.
  if (missing.problem !== undefined) throw new SessionArgumentError([`${missing.problem}.`, missing.known].filter(Boolean).join(" "));
  const options: SessionOptions = {
    ...own,
    ...(headless !== undefined ? { headless } : {}),
    ...(hints ? { persona: sessionPersona(hints) } : {}),
  };
  const fullSpeed = args.network_profile === FULL_SPEED;
  return browserSessions().run({ name: session, tool, options, viewport, needsPage: url === undefined }, async (lease) => {
    const result = await run(placeIn(lease, url, fullSpeed));
    if (result.status === "error") {
      const lost = await lease.checkAfterFailure();
      if (lost) Object.assign(result, { error: lost.message, error_code: lost.code });
    }
    return { result, notices: lease.notices.map(noticeText) };
  });
}

function sessionPersona(hints: SeePersonaHints): NonNullable<SessionOptions["persona"]> {
  return {
    id: hints.id!,
    locale: hints.locale,
    timezone: hints.timezone,
    viewport: hints.viewport,
    userAgent: hints.user_agent,
    networkProfile: hints.network_profile,
  };
}

function placeIn(lease: SessionLease, url: string | undefined, fullSpeed: boolean): CallPlace {
  const { persona, networkProfile } = lease.settings;
  const stay = url === undefined;
  return {
    // The page chose the address it is at; credentials in it are the user's.
    url: url ?? redactUrl(lease.page.url()),
    persona: {
      ...(persona !== undefined ? { id: persona } : {}),
      ...(networkProfile !== undefined && !fullSpeed ? { network_profile: networkProfile } : {}),
    },
    _open: (cfg) => openPageInSession(lease, cfg, stay),
  };
}

function noticeText(notice: SessionNotice): string {
  return `${notice.code}: ${notice.text}`;
}

/** `reply` with each of `notices` as a block of its own after it. */
export function withNotices(reply: ToolResult<ToolContent>, notices: readonly string[]): ToolResult<ToolContent> {
  return notices.reduce<ToolResult<ToolContent>>((r, text) => withNotice(r, text), reply);
}
