/**
 * The browser sessions of this process, by name.
 *
 * A call names its session; the first call to use a name opens it, and later
 * ones go on in the same browser. How many there can be is limited here for
 * the process and in records.ts for the machine. What a caller must know
 * about a session that ended by itself (its page and its unsaved sign-ins
 * are gone) is kept until the next call that uses the name has been told.
 */
import * as fs from "node:fs";
import type { Cookie } from "playwright";

import { refuseUnsupported, type OtherBrowser } from "../browser/browser-name.js";
import { callSignal, CallCancelledError } from "../call-scope.js";
import { addressOf } from "../failed-load.js";
import { gotoChecked } from "../net-guard/navigation.js";
import { beginChainFor } from "../net-guard/scope.js";
import { howLong, SessionArgumentError, SessionError, type SessionNotice } from "./errors.js";
import {
  BrowserSession,
  noPage,
  type HandoffState,
  type LeaseRequest,
  type SessionDeps,
  type SessionEnd,
  type SessionLease,
} from "./browser-session.js";
import { checkHasSites, checkName, checkUnchanged, settingsFor, type SessionOptions, type SessionSettings, type Viewport } from "./options.js";

/** How many ended sessions are remembered for the next call that uses their name. */
const ENDED_KEPT = 50;

export interface SessionUse {
  /** The session's name. */
  name: string;
  /** The tool that uses it, for what other calls are told. */
  tool: string;
  /** The settings this call gives. Used to open the session, and compared with those of an open one. */
  options?: SessionOptions;
  /** Can change with every call. */
  viewport?: Viewport;
  /** The call gives no address and goes on with the page that is open. */
  needsPage?: boolean;
  /** Defaults to the signal of the tool call that is running. */
  signal?: AbortSignal;
}

export interface SessionInfo {
  name: string;
  /** Left out while a person has the browser. */
  url?: string;
  tabs: number;
  headless: boolean;
  /** Absent for Chromium. */
  browser?: OtherBrowser;
  profile?: string;
  sites?: string[];
  /** How long until what changed in its cookies and storage is in the profile. */
  notSavedMs?: number;
  /** The tool using it now, or `a person`. */
  busyWith?: string;
  unusedMs: number;
}

interface Ended {
  how: SessionEnd;
  settings: SessionSettings;
}

/** A session that a person has now. */
export interface HandedOver {
  state: HandoffState;
  /** The only sites its tabs may go to. */
  sites?: readonly string[];
  /** Set when it had no window and was opened again with one, and what that cost. */
  reopened?: {
    /** Tabs besides the one that was opened again. */
    otherTabs: number;
    /** Its page did not load again. */
    pageMissing: boolean;
    /** Its old browser had to be killed, so its last changes may not be saved. */
    notSaved: boolean;
  };
}

/** How long the page of a session gets to load again in its new window. The person can reload it after that. */
const RELOAD_LIMIT_MS = 30_000;

export interface RegistryDeps extends SessionDeps {
  maxSessions: number;
}

export class BrowserSessionRegistry {
  private readonly sessions = new Map<string, BrowserSession>();
  /** Sessions whose browser is still closing: a new one under the name waits for it. */
  private readonly closing = new Map<string, Promise<unknown>>();
  private readonly ended = new Map<string, Ended>();
  /** Every session whose browser may still be there. */
  private readonly records = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: RegistryDeps) {}

  /**
   * Run `work` in the session `use.name`, opening it when there is none.
   * Waits for the session's earlier calls. The session stays busy until
   * `work` has settled, so `work` should stop soon after its call is
   * cancelled.
   */
  async run<T>(use: SessionUse, work: (lease: SessionLease) => Promise<T>): Promise<T> {
    const { name, tool, options = {} } = use;
    checkName("session", name);
    if (options.profile !== undefined) checkName("profile", options.profile);
    const signal = use.signal ?? callSignal();
    const request = { tool, signal, needsPage: use.needsPage ?? false, viewport: use.viewport };
    // Every turn of the loop meets a session that ended before its turn came.
    for (;;) {
      await this.closing.get(name);
      const session = this.sessions.get(name) ?? this.create(name, options, request.needsPage);
      checkUnchanged(name, session.settings, session.gotWindow ? { ...options, headless: undefined } : options);
      const giveBack = await session.turns.take(tool, signal);
      try {
        const done = await this.inTurn(session, request, work);
        if (done) return done.result;
      } finally {
        giveBack();
      }
    }
  }

  /** What `run` does once it has the session's turn. Undefined when the session has ended before it. */
  private async inTurn<T>(
    session: BrowserSession,
    request: LeaseRequest,
    work: (lease: SessionLease) => Promise<T>,
    cookies?: Cookie[],
  ): Promise<{ result: T } | undefined> {
    const { name } = session;
    if (session.over) return undefined;
    notWithPerson(session, request.tool);
    const opened = !session.isOpen;
    if (opened) await session.open(cookies);
    else if (!(await session.healthy()) || !(await session.claim())) return undefined;
    const before = opened ? this.whatBecameOf(name) : [];
    if (opened) this.ended.delete(name);
    try {
      return { result: await session.use(request, opened, before, work) };
    } finally {
      await session.release();
    }
  }

  private create(name: string, options: SessionOptions, needsPage: boolean): BrowserSession {
    if (this.stopped) throw new SessionError("session_lost", "The PixelCheck server is stopping, so no session can be opened.");
    // Nothing is opened for a call that cannot use it.
    if (needsPage) throw noPage(name, this.whatBecameOf(name));
    if (this.sessions.size >= this.deps.maxSessions) throw this.full();
    const earlier = this.ended.get(name)?.settings;
    const given = settingsFor(options);
    const settings = earlier ? { ...given, ...keptFrom(earlier, options) } : given;
    checkHasSites(settings);
    const { browser, networkProfile, sites, profile } = settings;
    refuseUnsupported(browser, { networkProfile, sites: sites !== undefined, profile: profile !== undefined });
    return this.add(name, settings);
  }

  private add(name: string, settings: SessionSettings): BrowserSession {
    const session = new BrowserSession(
      name,
      settings,
      this.deps,
      (s, how, closed) => this.onEnd(s, how, closed),
    );
    this.sessions.set(name, session);
    this.records.add(session.id);
    return session;
  }

  /**
   * Give the browser of a session to a person, after the calls before this
   * one. One without a window is opened again with one, on the address it was
   * at, when it has a saved profile to carry its sign-ins over.
   */
  async handOver(name: string, signal: AbortSignal | undefined = callSignal()): Promise<HandedOver> {
    checkName("session", name);
    const session = this.sessions.get(name);
    if (!session || (!session.withPerson && session.url === "about:blank")) {
      const what = session ? `Session ${name} has no page open now` : `There is no session ${name}`;
      throw new SessionArgumentError(
        [...this.whatBecameOf(name).map((n) => n.text), `${what}. Open the page first with see or act, \`session\` and \`headless: false\`.`].join(" "),
      );
    }
    const request = { tool: "handoff", signal, needsPage: true, viewport: undefined };
    const moving = await this.run({ name, ...request }, async (lease) => {
      const current = this.sessions.get(name)!;
      if (lease.settings.headless) return this.moveToWindow(current, lease, signal);
      await current.handOver();
      return undefined;
    });
    const reopened = moving && (await this.reopen(moving, request));
    const now = this.sessions.get(name);
    if (!now) throw noPage(name, this.whatBecameOf(name));
    const { sites } = now;
    return { state: now.handoffState(), ...(sites ? { sites } : {}), ...(reopened ? { reopened } : {}) };
  }

  /** End a session without a window, and put one with a window in its place, which is still to be opened. */
  private async moveToWindow(old: BrowserSession, lease: SessionLease, signal: AbortSignal | undefined): Promise<Moving> {
    const { page, context, settings } = lease;
    if (settings.profile === undefined) {
      throw new SessionArgumentError(
        `Session ${old.name} has no window, and no saved profile to keep its sign-ins in while it is opened again with one. ` +
          "Close it, and open the page again with `headless: false`; then hand it over.",
      );
    }
    const problem = this.deps.whyNoWindow();
    if (problem) throw new SessionArgumentError(problem);
    const left = {
      url: addressOf(page),
      viewport: page.viewportSize() ?? undefined,
      otherTabs: old.tabs - 1,
      // Those without an expiry date go when a browser closes, and a sign-in
      // that is half done needs them; the others are in the profile only if it closes in time.
      cookies: await context.cookies(),
    };
    if (signal?.aborted) throw new CallCancelledError(signal.reason);
    // Nothing is waited for from here on, so that a call that waits for the
    // old session finds the new one in its place, with its turn taken.
    const closed = old.end("closed");
    const session = this.add(old.name, { ...settings, headless: false });
    session.gotWindow = true;
    return { session, turn: session.turns.take("handoff"), closed, ...left };
  }

  private async reopen({ session, turn, closed, ...left }: Moving, request: LeaseRequest): Promise<HandedOver["reopened"]> {
    const giveBack = await turn;
    try {
      const notSaved = !(await closed);
      let pageMissing = false;
      const again = { ...request, needsPage: false, viewport: left.viewport };
      const load = async ({ page }: SessionLease): Promise<void> => {
        beginChainFor(page, left.url);
        // It is the person's to deal with: they can reload it.
        await gotoChecked(page, left.url, { timeout: RELOAD_LIMIT_MS }).catch(() => (pageMissing = true));
        await session.handOver();
      };
      await this.inTurn(session, again, load, left.cookies);
      return { otherTabs: left.otherTabs, pageMissing, notSaved };
    } catch (err) {
      const { name, settings } = session;
      await session.end("closed");
      // The next call finds what the session was, without the window it could not have.
      this.ended.set(name, { how: "closed", settings: { ...settings, headless: true } });
      throw new Error(
        `Session ${name} could not be opened again with a window, and is closed now.\nIts sign-ins are kept in the profile ${settings.profile}: ` +
          `a call with a url opens it again without a window.\nDetail: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    } finally {
      giveBack();
    }
  }

  /** Wait for the person who has a session's browser, at most as long as one call may. */
  async waitForPerson(name: string, signal: AbortSignal | undefined = callSignal()): Promise<HandoffState> {
    checkName("session", name);
    const state = await this.sessions.get(name)?.waitForPerson(signal);
    if (state && state.status !== "browser_gone") return state;
    const gone = this.whatBecameOf(name).map((n) => n.text);
    if (gone.length > 0) throw new SessionError("session_lost", `${gone.join(" ")} Pass url to see or act to open one again.`);
    throw new SessionArgumentError(`Session ${name} is not with a person, so there is nobody to wait for. The tool handoff gives it to one.`);
  }

  private onEnd(session: BrowserSession, how: SessionEnd, closed: Promise<unknown>): void {
    const { name } = session;
    if (this.sessions.get(name) === session) this.sessions.delete(name);
    this.closing.set(name, closed);
    void closed.then(() => {
      if (this.closing.get(name) === closed) this.closing.delete(name);
      this.records.delete(session.id);
    });
    // One that never opened, or that the caller closed, leaves nothing to tell.
    if (how === "closed" || !session.isOpen) return;
    this.ended.delete(name);
    this.ended.set(name, { how, settings: session.settings });
    if (this.ended.size > ENDED_KEPT) this.ended.delete(this.ended.keys().next().value!);
  }

  private whatBecameOf(name: string): SessionNotice[] {
    const ended = this.ended.get(name);
    if (!ended) return [];
    const { profile } = ended.settings;
    // Chromium writes them within about a minute (saved-login.ts), and when it closes.
    const lately = ended.how === "lost" ? ", except any from its last minute" : "";
    const gone = profile
      ? `Its tabs are gone; its sign-ins are kept in the profile ${profile}${lately}.`
      : "Its tabs and its sign-ins are gone.";
    switch (ended.how) {
      case "idle":
        return [{ code: "session_idle_closed", text: `Session ${name} had been closed because it was not used for ${howLong(this.deps.idleMs)}. ${gone}` }];
      case "evicted":
        return [{ code: "session_evicted", text: `Session ${name} had been closed to make room for another one, because it was unused the longest. ${gone}` }];
      default:
        return [{ code: "session_lost", text: `The browser of session ${name} was gone: it crashed or was closed. ${gone}` }];
    }
  }

  private full(): SessionError {
    const lines = this.list().map(
      ({ name, busyWith, unusedMs, url }) =>
        `- ${name}: ${busyWith ? `in use by ${busyWith}` : `unused for ${howLong(unusedMs)}`}${url === undefined ? "" : `, at ${siteOf(url)}`}`,
    );
    return new SessionError(
      "session_limit",
      `This server already has ${lines.length} ${lines.length === 1 ? "session" : "sessions"} open, the most it can have:\n${lines.join("\n")}\n` +
        "Use one of these, or close one first. PIXELCHECK_MAX_SESSIONS in the server's environment changes the limit.",
    );
  }

  /** The open sessions, oldest first. */
  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => ({
      name: s.name,
      ...(s.withPerson ? {} : { url: s.url }),
      tabs: s.tabs,
      headless: s.settings.headless,
      ...(s.settings.browser !== undefined ? { browser: s.settings.browser } : {}),
      ...(s.settings.profile !== undefined ? { profile: s.settings.profile } : {}),
      ...(s.settings.sites !== undefined ? { sites: s.settings.sites } : {}),
      ...(s.notSavedMs > 0 ? { notSavedMs: s.notSavedMs } : {}),
      ...(s.withPerson ? { busyWith: "a person" } : s.turns.tool !== undefined ? { busyWith: s.turns.tool } : {}),
      unusedMs: s.unusedMs,
    }));
  }

  /**
   * Close one session, after the calls before this one. Returns what there is
   * to say about it, normally nothing, or undefined when there is none by
   * that name.
   */
  async close(name: string, signal: AbortSignal | undefined = callSignal()): Promise<SessionNotice[] | undefined> {
    const session = this.sessions.get(name);
    this.ended.delete(name);
    if (!session) return undefined;
    let wasKilled: boolean;
    const giveBack = await session.turns.take("session", signal);
    try {
      notWithPerson(session, "session");
      wasKilled = !(await session.end("closed"));
    } finally {
      giveBack();
    }
    this.ended.delete(name);
    const { profile } = session.settings;
    if (!wasKilled || profile === undefined) return [];
    return [
      {
        code: "login_not_saved",
        text: `The browser of session ${name} did not close and was killed, so what changed in its last minute, a sign-in too, may be missing from the profile ${profile}.`,
      },
    ];
  }

  /**
   * Delete a saved profile, with every sign-in in it. Returns false when there
   * is none by that name. Fails with `profile_busy` while a session uses it,
   * here or in another process.
   */
  async forget(profile: string): Promise<boolean> {
    checkName("profile", profile);
    const dir = this.deps.profileDir(profile);
    return this.deps.records.withFreeProfile(profile, async () => {
      if (!fs.existsSync(dir)) return false;
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 });
      return true;
    });
  }

  /** Close every session now, also those in use, and open no more. Never rejects. */
  async stop(graceMs: number): Promise<void> {
    this.stopped = true;
    for (const session of this.sessions.values()) void session.end("stopped", graceMs);
    await Promise.all(this.closing.values());
  }

  /** Remove the records of the sessions that are still there. For the moment the process ends. */
  forgetRecords(): void {
    for (const id of this.records) this.deps.records.remove(id);
  }
}

/** A session on its way from a browser without a window to one with a window. */
interface Moving {
  session: BrowserSession;
  /** The turn in it, which nobody else can have had. */
  turn: Promise<() => void>;
  /** Settles when the old browser is gone; false when it had to be killed. */
  closed: Promise<boolean>;
  url: string;
  viewport: Viewport | undefined;
  otherTabs: number;
  cookies: Cookie[];
}

/** Refuse a call while a person has the session's browser. */
function notWithPerson(session: BrowserSession, tool: string): void {
  if (!session.withPerson) return;
  throw new SessionError(
    "handed_over",
    `A person has the browser of session ${session.name}, so this ${tool} call did nothing. ` +
      "Until they are done no call can use it. Call wait_for_human to wait for them, or use another session name.",
  );
}

/** Which site a tab is at. Only that: the page chooses the rest of its address, which is not repeated in PixelCheck's own words. */
function siteOf(url: string): string {
  if (url === "about:blank") return "an empty page";
  try {
    const { origin, protocol } = new URL(url);
    return origin === "null" ? protocol : origin;
  } catch {
    return "an unknown address";
  }
}

/** What an ended session was opened with, where the call that reopens it does not say otherwise. */
function keptFrom(earlier: SessionSettings, now: SessionOptions): Partial<SessionSettings> {
  const { locale, timezone, headless, browser, persona, profile, sites, userAgent, networkProfile, viewport } = earlier;
  const sameProfile = now.profile === undefined || now.profile === profile;
  return {
    ...(now.locale === undefined && !now.persona ? { locale } : {}),
    ...(now.timezone === undefined && !now.persona ? { timezone } : {}),
    ...(now.headless === undefined ? { headless } : {}),
    ...(now.browser === undefined && browser !== undefined ? { browser } : {}),
    ...(now.profile === undefined && profile !== undefined ? { profile } : {}),
    ...(now.sites === undefined && sameProfile && sites !== undefined ? { sites } : {}),
    ...(now.persona
      ? {}
      : {
          viewport,
          ...(persona ? { persona } : {}),
          ...(userAgent ? { userAgent } : {}),
          ...(networkProfile ? { networkProfile } : {}),
        }),
  };
}
