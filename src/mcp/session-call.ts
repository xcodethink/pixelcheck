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
 *
 * A session can belong to an audit the calling AI does (core/caller-audit).
 * It is then opened as the audit's persona and kept to its site, and every
 * call in it is recorded as a step.
 *
 * What every session did and saw is recorded in memory, for the `export` of
 * the tool `session` (core/evidence).
 */
import { BROWSER_NAMES, checkBrowser, type BrowserName } from "../core/browser/browser-name.js";
import { recordStep, type RecordedCall, type RecordedResult } from "../core/caller-audit/recorder.js";
import { auditForStep, auditIdOf, CallerAuditError, type CallerAudit } from "../core/caller-audit/store.js";
import { isCallCancelled } from "../core/call-scope.js";
import { refuseNotLocal } from "../core/net-guard/local-pages.js";
import { untoldRefusals } from "../core/net-guard/navigation.js";
import { currentNetGuard } from "../core/net-guard/scope.js";
import { openPageInSession, type OpenedPage, type OpenPageConfig } from "../core/browser/open-page.js";
import type { ActOptions } from "../core/primitives/act.js";
import type { SeePersonaHints } from "../core/primitives/see.js";
import { isSecretField } from "../core/codegen/redact-values.js";
import { pageAddress } from "../core/evidence/addresses.js";
import { evidenceFor, type EvidenceResult } from "../core/evidence/record.js";
import { watchCall } from "../core/evidence/watch.js";
import { getLogger } from "../core/logger.js";
import {
  browserSessions,
  checkLocale,
  checkSites,
  checkTimezone,
  MAX_SITES,
  SessionArgumentError,
  type SessionLease,
  type SessionNotice,
  type SessionOptions,
  SiteScope,
} from "../core/session/index.js";
import { withoutKnownSecretsDeep } from "../core/known-secrets.js";
import { redactUrl } from "../core/url-redaction.js";
import { fillSecret } from "../core/vault/fill.js";
import { refuseReadingOut } from "../core/vault/read-out.js";
import { FULL_SPEED, lookUpPersona, personaArg, requireString } from "./helpers.js";
import type { TextContent, ToolContent, ToolResult } from "./result.js";
import { withNotice } from "./startup.js";

const log = getLogger("mcp.session-call");

/** The input-schema entries `see` and `act` share. */
export const SESSION_ARGS = {
  session: {
    type: "string",
    description:
      "Name (a-z, 0-9, - and _) of a browser that stays open between calls, with its page, cookies and sign-ins. The first call opens it and fixes browser, profile, sites, persona, locale, timezone and headless. Closed after 30 minutes unused.",
  },
  browser: {
    type: "string",
    enum: BROWSER_NAMES,
    description: "Default chromium. The user installs the others.",
  },
  profile: {
    type: "string",
    description:
      "With `session` and `sites`: save its cookies and localStorage under this name, so a later session with it is still signed in. Test accounts only.",
  },
  sites: {
    type: "array",
    items: { type: "string" },
    maxItems: MAX_SITES,
    description:
      "With `session`: the only sites its pages may go to, such as localhost:3000 or *.example.com (subdomains too), with the one it signs in on. Images and scripts from others still load.",
  },
  locale: {
    type: "string",
    description: "Such as vi-VN. Overrides the persona's.",
  },
  timezone: {
    type: "string",
    description: "Such as Asia/Tokyo. Overrides the persona's.",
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
  browser?: BrowserName;
  viewport?: { width: number; height: number };
  /** Set in a session. */
  _open?: (cfg: OpenPageConfig) => Promise<OpenedPage>;
  /** Set in an audit's session: the script errors decide a criterion. */
  includeConsole?: true;
  _settings?: ActOptions["_settings"];
  _typed?: ActOptions["_typed"];
  _fillSecret?: ActOptions["_fillSecret"];
  _session?: ActOptions["_session"];
  _worksOn?: ActOptions["_worksOn"];
}

/** The parts of a `see` or `act` result that a session can change, or an audit records. */
interface CallResult extends EvidenceResult {
  error_code?: string;
}

export interface PlacedCall<R> {
  result: R;
  /** What the reply has to say about the browser it worked in. */
  notices: string[];
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The two settings only a session has: where its pages may go, and where its sign-ins are saved. */
function savedLoginArgs(args: Record<string, unknown>, url: string | undefined): Pick<SessionOptions, "profile" | "sites"> {
  const profile = args.profile ?? undefined;
  const given = args.sites ?? undefined;
  if (profile === undefined && given === undefined) return {};
  if (sessionArg(args) === undefined) {
    throw new SessionArgumentError("`profile` and `sites` are settings of a browser that stays open: give it a name with `session` as well.");
  }
  if (profile !== undefined && typeof profile !== "string") throw new SessionArgumentError("`profile` must be a string: the name of the saved profile.");
  const sites = given === undefined ? undefined : checkSites(given);
  if (sites && url !== undefined && !new SiteScope(sites).allows(url)) {
    throw new SessionArgumentError(`\`url\` is not on one of the \`sites\` this call gives (${sites.join(", ")}). Add its site to them.`);
  }
  return { ...(profile !== undefined ? { profile } : {}), ...(sites ? { sites } : {}) };
}

function viewportArg(args: Record<string, unknown>): { width: number; height: number } | undefined {
  const { viewport_width: width, viewport_height: height } = args;
  return typeof width === "number" && typeof height === "number" && width && height ? { width, height } : undefined;
}

/** What an audit gives its session. The call may say the same, or open more sites; it is refused when it asks for another persona. */
function auditOptions(audit: CallerAudit, args: Record<string, unknown>, sites: string[] | undefined): SessionOptions {
  for (const name of ["persona", "locale", "timezone"] as const) {
    const value = stringArg(args[name]);
    const has = name === "persona" ? audit.persona.id : audit.persona[name];
    if (value !== undefined && value !== has) {
      throw new CallerAuditError(`This session is an audit as ${audit.persona.id} (${name} ${has}). Leave ${name} out, or start another audit for ${JSON.stringify(value.slice(0, 80))}.`);
    }
  }
  if (sites && !new SiteScope(sites).allows(audit.url)) {
    throw new CallerAuditError(`\`sites\` has to include the audited site as well: ${audit.sites.join(", ")}.`);
  }
  const { id, locale, timezone, viewport, network_profile: networkProfile } = audit.persona;
  return { persona: { id, locale, timezone, viewport, networkProfile }, sites: sites ?? audit.sites };
}

/** Record a call in an audit's session. Returns what the reply says about it. */
async function recordInAudit(audit: CallerAudit, call: RecordedCall, result: RecordedResult, lease: SessionLease): Promise<string[]> {
  // The reply of a cancelled call is not sent, so its step would be cited by no one.
  if (isCallCancelled()) return [];
  // The first notice says what became of the browser before, if it did not end at the caller's wish.
  const ended = lease.notices.find((n) => n.code === "session_lost" || n.code === "session_idle_closed" || n.code === "session_evicted");
  const step = await recordStep(audit, call, result, {
    sites: lease.settings.sites,
    ...(lease.opened && audit.steps.length > 0 ? { interruption: ended?.text ?? "The session was closed and opened again." } : {}),
  });
  if (!step) return [];
  const left = audit.max_steps - audit.steps.length - 1;
  return [
    `audit_step: recorded as ${step.id}${step.screenshot === undefined ? ", without a screenshot, so no issue can name it" : ""}. ` +
      `${left === 0 ? "That was the last step" : `${left} left`}; then call ${audit.tool} with audit_id ${audit.id} and your verdict.`,
  ];
}

/** Run one call of `tool` in the browser its arguments ask for. `url` is what {@link urlArg} returned. */
export async function runInPlace<R extends CallResult>(
  tool: "see" | "act",
  args: Record<string, unknown>,
  url: string | undefined,
  run: (place: CallPlace) => Promise<R>,
): Promise<PlacedCall<R>> {
  const session = sessionArg(args);
  const browser = checkBrowser(args.browser);
  if (browser === "webkit" && url !== undefined) refuseNotLocal(url);
  const headless = typeof args.headless === "boolean" ? args.headless : undefined;
  const viewport = viewportArg(args);
  const locale = stringArg(args.locale);
  const timezone = stringArg(args.timezone);
  const own = {
    ...(locale !== undefined ? { locale: checkLocale(locale) } : {}),
    ...(timezone !== undefined ? { timezone: checkTimezone(timezone) } : {}),
  };
  const saved = savedLoginArgs(args, url);
  const auditId = session === undefined ? undefined : auditIdOf(session);
  if (auditId !== undefined) {
    const audit = auditForStep(auditId);
    if (browser !== undefined && browser !== "chromium") throw new CallerAuditError("This session is an audit, and audits use Chromium. Leave out `browser`.");
    const options: SessionOptions = { ...saved, ...(headless !== undefined ? { headless } : {}), ...auditOptions(audit, args, saved.sites) };
    return runInSession({ tool, args, url, name: session!, options, viewport, auditId, run });
  }
  const { hints, ...missing } = await lookUpPersona(personaArg(args), args.network_profile);

  if (session === undefined) {
    const persona = hints || Object.keys(own).length > 0 ? { ...hints, ...own } : undefined;
    const result = await run({ url: requireString(url, "url"), persona, headless, browser, ...(viewport ? { viewport } : {}) });
    return { result, notices: untoldRefusals(currentNetGuard()?.sites).map((text) => noticeText({ code: "site_refused", text })) };
  }

  // The persona is fixed for as long as the session is open, so a session
  // is not opened with another one than the call asked for.
  if (missing.problem !== undefined) throw new SessionArgumentError([`${missing.problem}.`, missing.known].filter(Boolean).join(" "));
  const options: SessionOptions = {
    ...own,
    ...saved,
    ...(headless !== undefined ? { headless } : {}),
    ...(browser !== undefined ? { browser } : {}),
    ...(hints ? { persona: sessionPersona(hints) } : {}),
  };
  return runInSession({ tool, args, url, name: session, options, viewport, run });
}

interface SessionCall<R> {
  tool: "see" | "act";
  args: Record<string, unknown>;
  url: string | undefined;
  name: string;
  options: SessionOptions;
  viewport: { width: number; height: number } | undefined;
  /** The audit the session belongs to. */
  auditId?: string;
  run: (place: CallPlace) => Promise<R>;
}

const samePage = (a: string, b: string): boolean => pageAddress(a) === pageAddress(b);

/** Record a call for the session's evidence. That never makes the call fail. */
function recordEvidence(lease: SessionLease, call: RecordedCall): Pick<CallPlace, "_typed"> & { end(result: EvidenceResult): Promise<void>; stop(): void } {
  const quietly = <T>(work: () => T): T | undefined => {
    try {
      return work();
    } catch (err) {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "a call is not in the session's evidence");
      return undefined;
    }
  };
  const evidence = evidenceFor(lease);
  const watch = quietly(() => watchCall(lease.context, (request) => evidence.knowsAnswerOf(request)));
  return {
    _typed: (value, field) => evidence.typed(value, isSecretField(field)),
    stop: () => watch?.stop(),
    end: async (result) => {
      // The reply of a cancelled call is not sent, so nobody knows what it saw.
      if (!watch || isCallCancelled()) return watch?.stop();
      // The links are read now: they are those of the page that was captured unless it has moved on since.
      const captured = (result.screenshot !== null || result.dom !== null) && samePage(lease.page.url(), result.url_final);
      const seen = await watch.end(captured ? lease.page : undefined);
      quietly(() => evidence.add(call, result, seen));
    },
  };
}

async function runInSession<R extends CallResult>(call: SessionCall<R>): Promise<PlacedCall<R>> {
  const { tool, args, url, name, options, viewport, auditId, run } = call;
  const fullSpeed = args.network_profile === FULL_SPEED;
  return browserSessions().run({ name, tool, options, viewport, needsPage: url === undefined }, async (lease) => {
    // Read when the call has its turn: the calls before it have added their steps.
    const audit = auditId === undefined ? undefined : auditForStep(auditId);
    const { steps, zoom, mocks, offline } = args;
    const worksOn = new Map<number, readonly string[]>();
    const done: RecordedCall = { tool, url, steps, worksOn, zoom, mocks, offline };
    // Those of the steps are looked at one by one, when their page is there.
    await refuseReadingOut(lease.page, [stringArg(args.wait_for), stringArg((zoom as { selector?: unknown } | undefined)?.selector)]);
    const evidence = recordEvidence(lease, done);
    const said = async (result: R): Promise<string[]> => {
      await evidence.end(result);
      return [...lease.notices.map(noticeText), ...(audit ? await recordInAudit(audit, done, result, lease) : [])];
    };
    let result: R;
    try {
      const place = { ...placeIn(lease, url, fullSpeed), _typed: evidence._typed, _worksOn: (step: number, on: readonly string[]) => worksOn.set(step, on), _fillSecret: secretsIn(lease.settings), ...(audit ? { includeConsole: true as const } : {}) };
      // What the page made of a password that was typed goes into no record of the call either.
      result = withoutKnownSecretsDeep(await run(place));
    } catch (err) {
      evidence.stop();
      throw err;
    }
    if (result.status === "error") {
      const lost = await lease.checkAfterFailure();
      if (lost) {
        Object.assign(result, { error: lost.message, error_code: lost.code });
        return { result, notices: await said(result) };
      }
    }
    await lease.addClosingNotices();
    return { result, notices: await said(result) };
  });
}

/** Only a session that keeps its sign-in, and is held to its sites, types passwords of the user's store. */
function secretsIn({ profile, sites }: SessionLease["settings"]): ActOptions["_fillSecret"] {
  if (profile === undefined || sites === undefined) return undefined;
  const scope = new SiteScope(sites);
  return (page, step, limitMs) => fillSecret(page, step, scope, limitMs);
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
  const { browser, persona, networkProfile, locale, timezone, userAgent, sites } = lease.settings;
  const scope = sites && new SiteScope(sites);
  const stay = url === undefined;
  return {
    // The page chose the address it is at; credentials in it are the user's.
    url: url ?? redactUrl(lease.page.url()),
    browser,
    persona: {
      ...(persona !== undefined ? { id: persona } : {}),
      ...(networkProfile !== undefined && !fullSpeed ? { network_profile: networkProfile } : {}),
    },
    _open: (cfg) => openPageInSession(lease, cfg, stay),
    _settings: { locale, timezone, userAgent },
    _session: scope ? { mayWorkIn: (address) => scope.allows(address) } : {},
  };
}

export function noticeText(notice: SessionNotice): string {
  return `${notice.code}: ${notice.text}`;
}

/** `reply` with each of `notices` as a block of its own after it. */
export function withNotices<C extends ToolContent>(reply: ToolResult<C>, notices: readonly string[]): ToolResult<C | TextContent> {
  return notices.reduce<ToolResult<C | TextContent>>((r, text) => withNotice(r, text), reply);
}
