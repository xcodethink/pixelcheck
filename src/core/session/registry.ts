/**
 * The browser sessions of this process, by name.
 *
 * A call names its session; the first call to use a name opens it, and later
 * ones go on in the same browser. How many there can be is limited here for
 * the process and in records.ts for the machine. What a caller must know
 * about a session that ended by itself (its page and its unsaved sign-ins
 * are gone) is kept until the next call that uses the name has been told.
 */
import { callSignal } from "../call-scope.js";
import { howLong, SessionError, type SessionNotice } from "./errors.js";
import { BrowserSession, noPage, type SessionDeps, type SessionEnd, type SessionLease } from "./browser-session.js";
import { checkName, checkUnchanged, settingsFor, type SessionOptions, type SessionSettings, type Viewport } from "./options.js";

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
  url: string;
  tabs: number;
  headless: boolean;
  profile?: string;
  /** The tool using it now. */
  busyWith?: string;
  unusedMs: number;
}

interface Ended {
  how: SessionEnd;
  settings: SessionSettings;
}

export interface RegistryDeps extends SessionDeps {
  maxSessions: number;
}

export class BrowserSessionRegistry {
  private readonly sessions = new Map<string, BrowserSession>();
  /** Sessions whose browser is still closing: a new one under the name waits for it. */
  private readonly closing = new Map<string, Promise<void>>();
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
      checkUnchanged(name, session.settings, options);
      const giveBack = await session.turns.take(tool, signal);
      try {
        if (session.over) continue;
        const opened = !session.isOpen;
        if (opened) await session.open();
        else if (!(await session.healthy()) || !(await session.claim())) continue;
        const before = opened ? this.whatBecameOf(name) : [];
        if (opened) this.ended.delete(name);
        try {
          return await session.use(request, opened, before, work);
        } finally {
          await session.release();
        }
      } finally {
        giveBack();
      }
    }
  }

  private create(name: string, options: SessionOptions, needsPage: boolean): BrowserSession {
    if (this.stopped) throw new SessionError("session_lost", "The PixelCheck server is stopping, so no session can be opened.");
    // Nothing is opened for a call that cannot use it.
    if (needsPage) throw noPage(name, this.whatBecameOf(name));
    if (this.sessions.size >= this.deps.maxSessions) throw this.full();
    const earlier = this.ended.get(name)?.settings;
    const settings = settingsFor(options);
    const session = new BrowserSession(
      name,
      earlier ? { ...settings, ...keptFrom(earlier, options) } : settings,
      this.deps,
      (s, how, closed) => this.onEnd(s, how, closed),
    );
    this.sessions.set(name, session);
    this.records.add(session.id);
    return session;
  }

  private onEnd(session: BrowserSession, how: SessionEnd, closed: Promise<void>): void {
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
    // Chromium writes cookies to disk every 30 seconds, and when it closes.
    const lately = ended.how === "lost" ? ", except any from its last 30 seconds" : "";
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
      (s) => `- ${s.name}: ${s.busyWith ? `in use by ${s.busyWith}` : `unused for ${howLong(s.unusedMs)}`}, at ${siteOf(s.url)}`,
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
      url: s.url,
      tabs: s.tabs,
      headless: s.settings.headless,
      ...(s.settings.profile !== undefined ? { profile: s.settings.profile } : {}),
      ...(s.turns.tool !== undefined ? { busyWith: s.turns.tool } : {}),
      unusedMs: s.unusedMs,
    }));
  }

  /** Close one session, after the calls before this one. False when there is none by that name. */
  async close(name: string, signal: AbortSignal | undefined = callSignal()): Promise<boolean> {
    const session = this.sessions.get(name);
    this.ended.delete(name);
    if (!session) return false;
    const giveBack = await session.turns.take("session", signal);
    try {
      await session.end("closed");
    } finally {
      giveBack();
    }
    this.ended.delete(name);
    return true;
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
  const { locale, timezone, headless, persona, profile, userAgent, networkProfile, viewport } = earlier;
  return {
    ...(now.locale === undefined && !now.persona ? { locale } : {}),
    ...(now.timezone === undefined && !now.persona ? { timezone } : {}),
    ...(now.headless === undefined ? { headless } : {}),
    ...(now.profile === undefined && profile !== undefined ? { profile } : {}),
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
