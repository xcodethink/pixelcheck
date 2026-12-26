/**
 * One browser that stays open between tool calls.
 *
 * It is opened by its first call, used by one call at a time (turns.ts), and
 * ends once: closed by the caller, for being unused, to make room, with the
 * server, or because the browser went away. An ended session is never
 * reopened; the registry makes a new one under the same name and says what
 * became of the old one.
 *
 * Its network guard and its browser live as long as the session. A call's
 * own cancel stops the call's work and leaves the browser open.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { BrowserContext, Cookie, Page } from "playwright";

import { CallCancelledError, runInCallScope, settlesWithin } from "../call-scope.js";
import { deleteAtExit, keepAtExit } from "../delete-at-exit.js";
import { getLogger } from "../logger.js";
import { takeSimulation } from "../mocks.js";
import { followPage, passOverRefusedSite, placeOf } from "../net-guard/navigation.js";
import { PageNotAnsweringError, withinReadLimit } from "../page-read-limit.js";
import type { NetGuardPolicy } from "../net-guard/policy.js";
import {
  closeScope,
  currentNetGuard,
  newNetGuardScope,
  recordAlsoIn,
  registerGuard,
  runInNetGuardScope,
  startScopedGuardProxy,
  type NetGuardScope,
} from "../net-guard/scope.js";
import { createOwnedTempDir } from "../temp-dir.js";
import { SessionArgumentError, SessionError, type SessionNotice } from "./errors.js";
import { afterHandoff, Handoff, openedByPerson, type HandoffEnd, type HandoffTimes } from "./handoff.js";
import type { SessionBrowser, SessionLauncher } from "./launch.js";
import type { SessionSettings, Viewport } from "./options.js";
import type { SessionRecords } from "./records.js";
import { SavedLogin } from "./saved-login.js";
import { SiteScope } from "./site-scope.js";
import { Turns } from "./turns.js";

const log = getLogger("session");

/** How long a browser gets to close before it is killed. */
export const CLOSE_GRACE_MS = 3_000;
/** How long a browser gets to answer before a call. A computer that was asleep can wake to a dead one. */
const PING_LIMIT_MS = 2_000;
/** The same for one that has just failed to answer. */
const HUNG_CLOSE_GRACE_MS = 500;
/** How long the work of a cancelled call may go on before its tab is closed, and then its browser. */
const CANCELLED_WORK_LIMIT_MS = 10_000;
const CLOSED_TAB_WORK_LIMIT_MS = 5_000;
/** How long a page gets to answer after a call that failed. */
const PAGE_PING_LIMIT_MS = 2_000;
/** How long the closing of one tab is waited for. */
const TAB_CLOSE_LIMIT_MS = 2_000;
/** How many calls in a row may leave a page that does not answer before its tab is replaced. */
const TIMEOUTS_BEFORE_NEW_TAB = 2;
export const MAX_TABS = 10;

/** Why a session is over. */
export type SessionEnd = "closed" | "idle" | "evicted" | "lost" | "stopped";

/** What the session code needs from outside, so that it can be tested without a browser. */
export interface SessionDeps {
  launch: SessionLauncher;
  records: SessionRecords;
  policy: () => NetGuardPolicy;
  /** The folder of a saved profile. */
  profileDir: (profile: string) => string;
  maxOnMachine: number;
  idleMs: number;
  turnWaitMs: number;
  handoff: HandoffTimes;
  /** Why this machine cannot show a browser window; undefined when it can. */
  whyNoWindow: () => string | undefined;
}

/** What a call gets to work with. Valid until its work has ended. */
export interface SessionLease {
  readonly session: string;
  /** The tab the call works in. Read it again after {@link usePage} or {@link replacePage}. */
  readonly page: Page;
  readonly context: BrowserContext;
  readonly settings: SessionSettings;
  /** True when the browser was opened for this call: the page is empty. */
  readonly opened: boolean;
  /** What the reply has to say about the session. Grows while the call runs. */
  readonly notices: readonly SessionNotice[];
  /** Work in another of the session's tabs, now and in later calls. */
  usePage(page: Page): void;
  /** Close the current tab, which may be stuck, and go on in a new, empty one. */
  replacePage(): Promise<Page>;
  /**
   * Look at what is left after a call that failed: the `session_lost` error
   * when the browser has gone, which is then why the call failed. When only
   * the page does not answer, that is counted: after two such calls in a row
   * the tab is replaced.
   */
  checkAfterFailure(): Promise<SessionError | undefined>;
  /**
   * Add to the notices what is known only when the call's work is done:
   * where its tabs were kept from going, and whether the sign-in is saved.
   */
  addClosingNotices(): Promise<void>;
}

/** How a handoff stands, for the caller. */
export type HandoffState =
  | { status: "with_person"; onBlockPage: boolean; msLeft: number }
  | { status: Exclude<HandoffEnd, "browser_gone">; text: string }
  | { status: "browser_gone" };

export interface LeaseRequest {
  tool: string;
  signal: AbortSignal | undefined;
  /** The call gives no address: it needs the page the last one left. */
  needsPage: boolean;
  viewport: Viewport | undefined;
}

export class BrowserSession {
  readonly id = `session-${randomBytes(8).toString("hex")}`;
  readonly turns: Turns;
  private readonly scope: NetGuardScope;
  private readonly sites: SiteScope | undefined;
  private readonly login: SavedLogin | undefined;
  /** Ends a launch that is under way. Not aborted once the browser is there, which has its own close. */
  private readonly launching = new AbortController();
  /** It was opened without a window, and again with one for a person: a call can go on asking for none. */
  gotWindow = false;
  private starting: Promise<void> | undefined;
  private browser: SessionBrowser | undefined;
  private current: Page | undefined;
  /** The size a call last asked for, for the tabs after it too. */
  private viewport: Viewport | undefined;
  private readonly crashed = new WeakSet<object>();
  /** Set while the session itself opens a tab, which does not count towards the limit and is no page's doing. */
  private ownTab = false;
  private tempDir: string | undefined;
  private notices: SessionNotice[] = [];
  /** The last time a person had the browser, or has it now. */
  private handoff: Handoff | undefined;
  /** During it a page tried to go to a site that is not on the list. */
  private siteMissed = false;
  /** How it ended has been said. */
  private handoffTold = false;
  private timeouts = 0;
  private lastUsed = performance.now();
  private idleTimer: NodeJS.Timeout | undefined;
  private ending: Promise<boolean> | undefined;

  constructor(
    readonly name: string,
    readonly settings: SessionSettings,
    private readonly deps: SessionDeps,
    /** Called once, as soon as the session is over; `closed` settles when its browser is gone too. */
    private readonly onEnd: (session: BrowserSession, how: SessionEnd, closed: Promise<unknown>) => void,
  ) {
    this.turns = new Turns(name, deps.turnWaitMs);
    this.scope = newNetGuardScope(deps.policy());
    const { sites, profile } = settings;
    if (sites) this.sites = this.scope.sites = new SiteScope(sites);
    if (profile !== undefined && this.sites) this.login = new SavedLogin(profile, this.sites);
  }

  get over(): boolean {
    return this.ending !== undefined;
  }

  get isOpen(): boolean {
    return this.browser !== undefined;
  }

  get url(): string {
    return this.current?.url() ?? "about:blank";
  }

  /** How many there are, without PixelCheck's own during a handoff. */
  get tabs(): number {
    if (!this.browser || this.over) return 0;
    return this.browser.context.pages().filter((page) => !this.handoff?.isDoneTab(page)).length;
  }

  /** A person has the browser: no call can use it, and nothing about it is told. */
  get withPerson(): boolean {
    return this.handoff !== undefined && this.handoff.ended === undefined;
  }

  get unusedMs(): number {
    return performance.now() - this.lastUsed;
  }

  /** How long until the changes to its cookies and storage are in its profile. 0 without one. */
  get notSavedMs(): number {
    return this.login?.notWrittenMs ?? 0;
  }

  /**
   * Start the browser, with `cookies` in it if there are any. The caller has
   * the turn. On a failure the session is over.
   */
  async open(cookies: Cookie[] = []): Promise<void> {
    try {
      await this.deps.records.reserve(
        { id: this.id, name: this.name, profile: this.settings.profile, idleMs: this.deps.idleMs },
        this.deps.maxOnMachine,
      );
      if (this.over) throw new CallCancelledError("the session was closed while it opened");
      // Not the call's own cancel: a browser that is starting is kept for the next call.
      this.starting = runInCallScope(this.launching.signal, () => runInNetGuardScope(this.scope, () => this.start(cookies)));
      await this.starting;
    } catch (err) {
      await this.end("closed");
      throw err;
    }
  }

  private async start(cookies: Cookie[]): Promise<void> {
    const guard = (await startScopedGuardProxy())!;
    const browser = await this.deps.launch({
      ...this.settings,
      userDataDir: this.profileFolder(),
      siteScope: this.sites,
      proxy: guard.proxy,
    });
    this.browser = browser;
    browser.onGone(() => void this.end(this.deps.records.wasEvicted(this.id) ? "evicted" : "lost"));
    if (this.over) throw new CallCancelledError("the session was closed while it opened");
    const { context } = browser;
    registerGuard(context, guard);
    if (cookies.length > 0) await context.addCookies(cookies);
    this.login?.begin(await context.cookies());
    await Promise.all(context.pages().map((page) => this.follow(page)));
    context.on("page", (page) => this.newTab(page));
    this.current = context.pages()[0] ?? (await this.openTab());
    if (browser.process) await this.deps.records.update(this.id, { browser: browser.process });
  }

  private profileFolder(): string {
    if (this.settings.profile !== undefined) {
      const dir = this.deps.profileDir(this.settings.profile);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    }
    this.tempDir = createOwnedTempDir("pixelcheck-session-");
    deleteAtExit(this.tempDir);
    return this.tempDir;
  }

  private async follow(page: Page, newTab = false): Promise<void> {
    page.once("crash", () => this.crashed.add(page));
    runInNetGuardScope(this.scope, () => followPage(page, newTab));
    const { login } = this;
    try {
      if (login) await this.browser!.watchStorage(page, (change) => login.storageChanged(change));
    } catch (err) {
      // A tab that closed at once.
      log.debug({ err: err instanceof Error ? err.message : String(err) }, "could not watch a tab's storage");
    }
  }

  private newTab(page: Page): void {
    void this.follow(page, !this.ownTab);
    if (this.ownTab || this.tabs <= MAX_TABS) return;
    void page.close().catch(() => undefined);
    if (this.notices.some((n) => n.code === "tab_limit")) return;
    this.notices.push({
      code: "tab_limit",
      text: `Session ${this.name} has ${MAX_TABS} tabs open, the most it can have, so a tab the page opened was closed again.`,
    });
  }

  /** Whether the browser still answers. The caller has the turn. */
  async healthy(): Promise<boolean> {
    if (this.over || !this.browser) return false;
    let answered = false;
    const ping = this.browser.ping().then(() => {
      answered = true;
    });
    await settlesWithin(ping, PING_LIMIT_MS);
    if (!answered) await this.end("lost", HUNG_CLOSE_GRACE_MS);
    return !this.over;
  }

  /** Mark the session as in use. False when it has been closed to make room for another. */
  async claim(): Promise<boolean> {
    if (await this.deps.records.update(this.id, { busy: true })) return !this.over;
    await this.end("evicted");
    return false;
  }

  /** The call that had the turn has ended. While a person has the browser it stays in use. */
  async release(): Promise<void> {
    if (!this.over && !this.withPerson) await this.unused();
  }

  /** Mark it as unused, and close it once it has been for long enough. */
  private async unused(): Promise<void> {
    this.lastUsed = performance.now();
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.turns.free) void this.end("idle");
    }, this.deps.idleMs);
    // An unused session does not keep the process running.
    this.idleTimer.unref?.();
    await this.deps.records.update(this.id, { busy: false }).catch((err: unknown) => {
      log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not update a session record");
    });
  }

  /** Give the browser to a person. The caller has the turn; from now on nobody gets one until the person is done. */
  async handOver(): Promise<void> {
    this.handoffTold = false;
    clearTimeout(this.idleTimer);
    const { context } = this.browser!;
    this.handoff = await Handoff.begin({
      context,
      page: this.current!,
      sites: this.sites?.sites,
      times: this.deps.handoff,
      openTab: () => this.openTab(),
      takeBack: (how) => this.takeBack(how),
    });
    this.scope.withPerson = true;
  }

  /** Wait for the person, at most as long as one call may. Undefined when nobody was given the browser. */
  async waitForPerson(signal: AbortSignal | undefined): Promise<HandoffState | undefined> {
    if (!this.handoff) return undefined;
    await this.handoff.wait(signal);
    return this.handoffState();
  }

  /** How the last handoff stands. Once it is over, this is when the caller is told. */
  handoffState(): HandoffState {
    const { handoff, deps } = this;
    const { ended, onBlockPage, msLeft } = handoff!;
    if (ended === undefined) return { status: "with_person", onBlockPage, msLeft };
    if (ended === "browser_gone") return { status: ended };
    this.handoffTold = true;
    const { newTabs } = handoff!;
    return {
      status: ended,
      text: afterHandoff(ended, { limitMs: deps.handoff.limitMs, newTabs, ...(this.siteMissed ? { sites: this.sites!.sites } : {}) }),
    };
  }

  /** For the reply of the first call after a handoff, when no call that waited has been told. */
  private handoffNotice(): SessionNotice[] {
    if (!this.handoff || this.handoffTold) return [];
    const state = this.handoffState();
    return "text" in state ? [{ code: "handoff_over", text: state.text }] : [];
  }

  /** The person is done. What happened meanwhile is not told to anyone, so it is dropped here. */
  private async takeBack(how: HandoffEnd): Promise<void> {
    this.scope.withPerson = false;
    if (how === "browser_gone") void this.end("lost");
    if (this.over) return;
    takeSimulation(this.browser!.context);
    // Only that it happened, which can be why the person got no further.
    this.siteMissed = (this.sites?.takeUntold() ?? []).length > 0;
    this.notices = [];
    await this.unused();
  }

  /** Run one call's work in the browser. The caller has the turn and has claimed the session. */
  async use<T>(request: LeaseRequest, opened: boolean, before: SessionNotice[], work: (lease: SessionLease) => Promise<T>): Promise<T> {
    const { signal, tool } = request;
    this.sites?.beginCall();
    const notices = [...before, ...this.handoffNotice(), ...this.notices];
    this.notices = notices;
    const call = currentNetGuard();
    const detach = call ? recordAlsoIn(this.scope, call) : undefined;
    let began = false;
    let stuck = false;
    const cancel = this.watchCancel(signal);
    try {
      return await runInNetGuardScope(this.scope, async () => {
        await this.preparePage(request);
        if (signal?.aborted) throw new CallCancelledError(signal.reason);
        began = true;
        return await work(
          this.lease(opened, notices, async () => {
            if (signal?.aborted) return undefined;
            // The failure can arrive before the news that the browser has gone.
            if (!(await this.healthy())) return this.lostDuring(tool, true, undefined);
            stuck = !(await settlesWithin(this.current!.evaluate(() => 0), PAGE_PING_LIMIT_MS));
            return undefined;
          }),
        );
      });
    } catch (err) {
      if (err instanceof PageNotAnsweringError) stuck = true;
      if (!signal?.aborted && !(await this.healthy())) throw this.lostDuring(tool, began, err);
      throw err;
    } finally {
      cancel.stop();
      detach?.();
      this.timeouts = stuck ? this.timeouts + 1 : 0;
      // Said in this call's reply, unless the call was cancelled before it had one.
      if (began || !signal?.aborted) this.notices = [];
      if (began && signal?.aborted) {
        this.notices.push({
          code: "call_cancelled",
          text: `The last ${tool} call in session ${this.name} was stopped before it had finished. The step it was at may have taken effect: look at the page before repeating it.`,
        });
      }
      if (cancel.closedTab) {
        this.notices.push({
          code: "tab_replaced",
          text: `The page in session ${this.name} did not let that call stop, so its tab was replaced by an empty one.`,
        });
      }
    }
  }

  private lease(
    opened: boolean,
    notices: SessionNotice[],
    checkAfterFailure: SessionLease["checkAfterFailure"],
  ): SessionLease {
    const page = (): Page => this.current!;
    return {
      session: this.name,
      get page() {
        return page();
      },
      context: this.browser!.context,
      settings: this.settings,
      opened,
      notices,
      usePage: (page) => {
        this.current = page;
        this.timeouts = 0;
      },
      replacePage: () => this.replacePage(),
      checkAfterFailure,
      addClosingNotices: async () => void notices.push(...this.refusedSites(), ...(await this.loginNotices())),
    };
  }

  /** The sites its tabs were kept from that the call's own error does not name. */
  private refusedSites(): SessionNotice[] {
    const refused = this.sites?.takeUntold() ?? [];
    return [false, true].flatMap((opened) => {
      // Named by their address without the path, which the page chose.
      const places = refused
        .filter((r) => (r.opened === true) === opened)
        .map(({ url, newTab }) => `${placeOf(url)}${newTab ? ", in a new tab" : ""}`);
      if (places.length === 0) return [];
      const [went, was] = opened ? ["went", "closed again"] : ["tried to go", "stopped"];
      return {
        code: "site_refused" as const,
        text:
          `A page ${went} to a site that is not one of this session's, and was ${was}: ${[...new Set(places)].join("; ")}. ` +
          `The sites are ${this.sites!.sites.join(", ")}.`,
      };
    });
  }

  private async loginNotices(): Promise<SessionNotice[]> {
    if (!this.login) return [];
    let notices: SessionNotice[] = [];
    const reading = this.browser!.context.cookies().then((cookies) => {
      notices = this.login!.afterCall(cookies);
    });
    // Nothing is said when the browser does not answer; the next call finds that out.
    await settlesWithin(reading, PING_LIMIT_MS);
    return notices;
  }

  /** Make sure there is a tab that can be used, and that it holds a page when the call needs one. */
  private async preparePage(request: LeaseRequest): Promise<void> {
    const page = this.current!;
    const { context } = this.browser!;
    // What it tried between the calls does not fail this one: it is told as a notice.
    await passOverRefusedSite(page);
    const say = (code: SessionNotice["code"], text: string): void => void this.notices.push({ code, text });
    if (this.crashed.has(page)) {
      await this.replacePage();
      say("tab_replaced", `The page in session ${this.name} crashed, so its tab was replaced by an empty one.`);
    } else if (page.isClosed()) {
      const others = context.pages().filter((p) => !this.crashed.has(p) && !openedByPerson(p));
      this.current = others.at(-1) ?? (await this.openTab());
      say(
        "tab_closed",
        `The tab that session ${this.name} was working in was closed${this.handoff ? "" : " by the page"}. ` +
          (others.length > 0 ? "The newest of its other tabs is used instead." : "An empty one was opened instead."),
      );
    } else if (this.timeouts >= TIMEOUTS_BEFORE_NEW_TAB) {
      await this.replacePage();
      say(
        "tab_replaced",
        `The page in session ${this.name} did not answer in ${TIMEOUTS_BEFORE_NEW_TAB} calls in a row, so its tab was replaced by an empty one. The session's cookies are kept.`,
      );
    }
    // From an empty tab, `act` can still switch to one that a person opened.
    const canSwitch = request.tool === "act" && context.pages().some(openedByPerson);
    if (request.needsPage && this.url === "about:blank" && !canSwitch) {
      throw noPage(this.name, [...this.notices, ...this.refusedSites()]);
    }
    if (request.viewport) this.viewport = request.viewport;
    const size = this.viewport;
    // Again for a tab that was opened, or taken, since the call that asked for it.
    if (size) await withinReadLimit(this.current!.setViewportSize(size), "changing its size");
  }

  private async openTab(): Promise<Page> {
    this.ownTab = true;
    try {
      return await this.browser!.context.newPage();
    } finally {
      this.ownTab = false;
    }
  }

  private async replacePage(): Promise<Page> {
    const old = this.current!;
    // The new one first: a browser whose last tab closes can close too.
    this.current = await this.openTab();
    this.timeouts = 0;
    await settlesWithin(old.close(), TAB_CLOSE_LIMIT_MS);
    return this.current;
  }

  /**
   * The work of a cancelled call normally ends by itself: it stops at its
   * next step, or when the step's own time is over. Work that goes on holds
   * the session, so after a while its tab is closed, which ends whatever
   * waits for the page, and in the end the browser.
   */
  private watchCancel(signal: AbortSignal | undefined): { stop: () => void; readonly closedTab: boolean } {
    let timer: NodeJS.Timeout | undefined;
    let closedTab = false;
    const closeTab = (): void => {
      closedTab = true;
      log.warn({ session: this.name }, "a cancelled call did not stop; closing its tab");
      timer = setTimeout(() => void this.end("lost", HUNG_CLOSE_GRACE_MS), CLOSED_TAB_WORK_LIMIT_MS);
      void this.replacePage().catch(() => undefined);
    };
    const onAbort = (): void => {
      timer = setTimeout(closeTab, CANCELLED_WORK_LIMIT_MS);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    return {
      stop: () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      },
      get closedTab() {
        return closedTab;
      },
    };
  }

  private lostDuring(tool: string, began: boolean, cause: unknown): SessionError {
    return new SessionError(
      "session_lost",
      `The browser of session ${this.name} ended while this ${tool} call was using it. ` +
        (began ? "What the call had done until then may have taken effect. " : "The call had not started. ") +
        "The session's tabs are gone. The next call with a url opens a new browser under the same name.",
      { cause },
    );
  }

  /**
   * End the session: close the browser, or kill it after `graceMs`, then
   * its guard, its temporary profile and its record. Does it once, whoever
   * asks first; everyone gets the same promise. Resolves with whether the
   * browser closed by itself, or had not opened. Never rejects.
   */
  end(how: SessionEnd, graceMs: number = CLOSE_GRACE_MS): Promise<boolean> {
    if (this.ending) return this.ending;
    clearTimeout(this.idleTimer);
    let done!: (byItself: boolean) => void;
    this.ending = new Promise((resolve) => (done = resolve));
    this.onEnd(this, how, this.ending);
    void this.handoff?.end("browser_gone");
    log.info({ session: this.name, how }, "session ended");
    void this.takeDown(graceMs).then(done, () => done(false));
    return this.ending;
  }

  private async takeDown(graceMs: number): Promise<boolean> {
    if (!this.browser && this.starting) {
      this.launching.abort("the session was closed");
      await settlesWithin(this.starting, graceMs);
    }
    const byItself = (await this.browser?.close(graceMs)) ?? true;
    await closeScope(this.scope).catch(() => undefined);
    if (this.tempDir) {
      try {
        await fs.promises.rm(this.tempDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 });
        keepAtExit(this.tempDir);
      } catch (err) {
        // Still written to: deleted at exit, or by the next process.
        log.warn({ err: err instanceof Error ? err.message : String(err) }, "could not delete a session's temporary profile");
      }
    }
    this.deps.records.remove(this.id);
    return byItself;
  }
}

/** How a session can have come to have no page, other than never having had one. */
const PAGE_GONE: ReadonlySet<SessionNotice["code"]> = new Set([
  "session_lost",
  "session_idle_closed",
  "session_evicted",
  "tab_replaced",
  "tab_closed",
  "site_refused",
]);

/** The error of a call without an address in a session without a page, saying what became of the page. */
export function noPage(session: string, notices: readonly SessionNotice[]): Error {
  const why = notices.filter((n) => PAGE_GONE.has(n.code)).map((n) => n.text);
  const text = [...why, `Session ${session} has no page open now. Pass url to open one.`].join(" ");
  return why.length > 0 ? new SessionError("session_lost", text) : new SessionArgumentError(text);
}
