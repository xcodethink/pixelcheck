/**
 * What every PixelCheck process on the machine knows about the open sessions.
 *
 * Each session has a small file in `run/` in PixelCheck's data folder: the
 * process that owns it, its browser's process, its saved profile, and when
 * it was last used. From these files a process counts the sessions on the
 * machine, sees that a saved profile is in use before it starts a browser on
 * it, and ends the browsers of owners that were killed.
 *
 * Changes are made under one lock file, so two processes cannot both take
 * the last place or the same profile. A file counts only while its owner is
 * running (process-identity.ts), so the file of a killed process never
 * holds a place.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { withFileLock } from "../file-lock.js";
import { getLogger } from "../logger.js";
import { killTree, ownIdentity, stillRunning, type ProcessIdentity } from "../process-identity.js";
import { getPackageVersion } from "../version.js";
import { howLong, SessionError } from "./errors.js";

const log = getLogger("session.records");

export interface SessionRecord {
  id: string;
  name: string;
  /** The PixelCheck version that wrote it. */
  version: string;
  owner: ProcessIdentity;
  /** Null until the browser has started, or when its process could not be told. */
  browser: ProcessIdentity | null;
  profile: string | null;
  busy: boolean;
  /** Milliseconds since the epoch: compared between processes. */
  lastUsed: number;
  /** How long its owner keeps it unused. */
  idleMs: number;
  /** Another process has ended its browser to make room. */
  evicted?: true;
}

/** A session unused for this long can be closed to make room for a new one. */
export const EVICT_AFTER_IDLE_MS = 5 * 60_000;

/**
 * An owner that cannot be checked (another container's, or one whose start
 * time could not be read) is believed for its idle limit and this much
 * more, the time its last call may have taken.
 */
const UNKNOWN_OWNER_EXTRA_MS = 60 * 60_000;

const FILE = /^session-[0-9a-f]+\.json$/;

/**
 * Kill a recorded browser and its processes, only when that process is
 * certainly the one recorded: the number is in use and the start time
 * matches. Returns whether the browser is gone or was killed.
 */
export async function endRecordedBrowser(browser: ProcessIdentity): Promise<boolean> {
  const running = await stillRunning(browser);
  if (running !== "yes") return running === "no";
  try {
    await killTree(browser.pid);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/** How long a browser whose owner is gone gets to end by itself. It takes about 150 ms. */
const ENDS_BY_ITSELF_MS = 500;
/** How long a killed browser gets to be gone, before its profile counts as in use. */
const KILLED_LIMIT_MS = 2_000;

async function hasGone(browser: ProcessIdentity, withinMs: number): Promise<boolean> {
  for (const until = performance.now() + withinMs; ; ) {
    if ((await stillRunning(browser)) === "no") return true;
    if (performance.now() > until) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * End a browser that no process owns any more. One with a saved profile gets
 * a moment to end by itself: as it does, it writes the cookies that were not
 * on disk yet.
 */
async function endLeftOver({ profile, browser }: SessionRecord): Promise<boolean> {
  if (profile !== null && (await hasGone(browser!, ENDS_BY_ITSELF_MS))) return true;
  return endRecordedBrowser(browser!);
}

export class SessionRecords {
  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Take a place for a session that is about to open. Fails with
   * `profile_busy` when another session uses the same saved profile, and
   * with `session_limit` when the machine has `limit` sessions and none has
   * been unused for {@link EVICT_AFTER_IDLE_MS}; otherwise the one unused
   * longest is closed.
   */
  async reserve(
    session: { id: string; name: string; profile: string | undefined; idleMs: number },
    limit: number,
  ): Promise<void> {
    await this.locked(async () => {
      const live = await this.live();
      if (session.profile !== undefined) await this.freeProfile(session.profile, live);
      if (live.length >= limit && !(await this.evictOne(live))) throw machineFull(live, this.now());
      this.write({
        id: session.id,
        name: session.name,
        version: getPackageVersion(),
        owner: ownIdentity(),
        browser: null,
        profile: session.profile ?? null,
        busy: true,
        lastUsed: this.now(),
        idleMs: session.idleMs,
      });
    });
  }

  /** Run `work`, which deletes a saved profile, while no session uses it and none can start to. Fails with `profile_busy` like {@link reserve}. */
  async withFreeProfile<T>(profile: string, work: () => Promise<T>): Promise<T> {
    return this.locked(async () => {
      await this.freeProfile(profile, await this.live(), "Close that session first, then forget the profile.");
      return work();
    });
  }

  /** Change this process's own record. Returns false when another process has evicted the session. */
  async update(id: string, change: Partial<Pick<SessionRecord, "browser" | "busy">>): Promise<boolean> {
    return this.locked(() => {
      const record = this.read(id);
      if (!record || record.evicted) return false;
      this.write({ ...record, ...change, lastUsed: this.now() });
      return true;
    });
  }

  /** Whether another process has ended this session's browser to make room. */
  wasEvicted(id: string): boolean {
    return this.read(id)?.evicted === true;
  }

  /** Remove a record. Synchronous, so that it can be done as the process ends. Never throws. */
  remove(id: string): void {
    try {
      fs.rmSync(this.file(id), { force: true });
    } catch (err) {
      log.debug({ id, err: err instanceof Error ? err.message : String(err) }, "could not remove a session record");
    }
  }

  /**
   * End the browsers left by killed processes, and remove their records.
   * Chromium normally ends by itself when its owner does; one that was
   * stuck at that moment stays. A browser whose start time does not match
   * the record is another program by now, and is left alone. Never throws.
   */
  async sweep(): Promise<{ ended: number }> {
    let ended = 0;
    for (const record of this.all()) {
      if ((await stillRunning(record.owner)) !== "no") continue;
      if (record.browser && (await stillRunning(record.browser)) === "yes") {
        if (!(await endLeftOver(record))) continue;
        ended++;
        log.info({ pid: record.browser.pid }, "ended a browser left by a process that is gone");
      }
      this.remove(record.id);
    }
    return { ended };
  }

  private locked<T>(fn: () => Promise<T> | T): Promise<T> {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return withFileLock(path.join(this.dir, "sessions.lock"), fn);
  }

  /**
   * See that nothing uses a profile: no session in `live`, and no browser
   * whose owner was killed. Two browsers in one profile folder break it, and
   * Chromium's own answer to a second one is to wait 20 seconds and kill the
   * first.
   */
  private async freeProfile(profile: string, live: SessionRecord[], next = TWO_BROWSERS): Promise<void> {
    const holder = live.find((r) => r.profile === profile);
    if (holder) throw profileBusy(profile, holder, next);
    for (const record of this.all()) {
      if (record.profile !== profile || !record.browser) continue;
      if ((await stillRunning(record.browser)) !== "yes") continue;
      if (!(await endLeftOver(record)) || !(await hasGone(record.browser, KILLED_LIMIT_MS))) throw profileBusy(profile, record, next);
    }
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }

  private read(id: string): SessionRecord | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file(id), "utf-8")) as SessionRecord;
      return typeof raw.owner?.pid === "number" && typeof raw.lastUsed === "number" ? { ...raw, id } : undefined;
    } catch {
      return undefined;
    }
  }

  private write(record: SessionRecord): void {
    const file = this.file(record.id);
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  private all(): SessionRecord[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .filter((n) => FILE.test(n))
      .map((n) => this.read(n.slice(0, -".json".length)))
      .filter((r) => r !== undefined);
  }

  /** The records that hold a place: not evicted, and with an owner that is running. */
  private async live(): Promise<SessionRecord[]> {
    const live: SessionRecord[] = [];
    for (const record of this.all()) {
      if (record.evicted) continue;
      const owner = await stillRunning(record.owner);
      if (owner === "no") continue;
      if (owner === "unknown" && this.now() > record.lastUsed + record.idleMs + UNKNOWN_OWNER_EXTRA_MS) continue;
      live.push(record);
    }
    return live;
  }

  /**
   * End the browser of the session unused longest, when it has been unused
   * long enough. Marked first, so its owner can say why it is gone. The
   * owner cannot start a call in it meanwhile: that takes the same lock.
   */
  private async evictOne(live: SessionRecord[]): Promise<boolean> {
    const idle = live
      .filter((r) => !r.busy && r.browser && this.now() - r.lastUsed > EVICT_AFTER_IDLE_MS)
      .sort((a, b) => a.lastUsed - b.lastUsed);
    for (const record of idle) {
      this.write({ ...record, evicted: true });
      if (await endRecordedBrowser(record.browser!)) return true;
      this.write(record);
    }
    return false;
  }
}

function describe(r: SessionRecord): string {
  return r.owner.pid === process.pid ? r.name : `${r.name} (process ${r.owner.pid})`;
}

const TWO_BROWSERS =
  "Two browsers cannot share a profile: close that session, wait until it has closed, or use another profile.";

function profileBusy(profile: string, holder: SessionRecord, next: string): SessionError {
  const who =
    holder.owner.pid === process.pid
      ? `session ${holder.name}`
      : `session ${holder.name} of another PixelCheck process (${holder.owner.pid})`;
  return new SessionError("profile_busy", `The saved profile ${profile} is in use by ${who}. ${next}`);
}

function machineFull(live: SessionRecord[], now: number): SessionError {
  const lines = live.map((r) => `- ${describe(r)}: ${r.busy ? "in use" : `unused for ${howLong(now - r.lastUsed)}`}`);
  return new SessionError(
    "session_limit",
    `This machine has ${live.length} browser sessions open, the most PixelCheck allows, ` +
      `and none has been unused for ${howLong(EVICT_AFTER_IDLE_MS)}:\n${lines.join("\n")}\n` +
      "Close one, or wait for one to become free.",
  );
}
