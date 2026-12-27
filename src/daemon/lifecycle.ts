/**
 * When the background program closes a browser, and when it ends itself.
 *
 * Nobody is connected to it between two commands, so it cannot see that its
 * user has gone as an MCP server does. It looks at three things instead,
 * once a second:
 *
 * - A session whose terminals (owner.ts) are all gone is closed. When every
 *   terminal it was ever used from is gone, the program ends.
 * - A program with no session open and no call running ends after an hour
 *   without a command. The sessions themselves close after their own idle
 *   time (core/session).
 * - A program whose state file is gone, or is another's, can be reached by no
 *   command any more, and ends.
 */
import type { ProcessIdentity } from "../core/process-identity.js";

/** How long the program stays when it has nothing open and nothing to do. */
export const DAEMON_IDLE_MS = 60 * 60_000;

/** How often it looks. A browser is to be gone within five seconds of its terminal. */
export const LOOK_EVERY_MS = 1_000;

export interface LifecycleDeps {
  idleMs: number;
  /** The names of the open sessions. */
  sessions: () => string[];
  closeSession: (name: string) => Promise<unknown>;
  /** Whether a process is there; true too when that cannot be told. */
  isThere: (owner: ProcessIdentity) => boolean;
  /** Whether a command can still find this program. */
  reachable: () => boolean;
  /** Close everything and end. */
  end: (why: string) => void;
  /** The time of day: an hour the machine slept counts. */
  now?: () => number;
}

/** A command that was not known to belong to any terminal. */
type Owner = ProcessIdentity | null;

export class Lifecycle {
  /** By session, and under "" those of calls without one. */
  private readonly owners = new Map<string, Owner[]>();
  private readonly closing = new Set<string>();
  private running = 0;
  private lastCall: number;
  private readonly now: () => number;

  constructor(private readonly deps: LifecycleDeps) {
    this.now = deps.now ?? Date.now;
    this.lastCall = this.now();
  }

  /** Whether another version, or other settings, would have to wait for this program. */
  get busy(): boolean {
    return this.running > 0 || this.deps.sessions().length > 0;
  }

  /** Count a call as running. Returns what to call when it has ended. */
  callBegins(): () => void {
    this.running++;
    return () => {
      this.running--;
      this.lastCall = this.now();
    };
  }

  /** A command from `owner` used `session`; null when it cannot be told whose it was. */
  usedBy(owner: Owner, session = ""): void {
    const known = this.owners.get(session) ?? [];
    if (known.some((o) => o?.pid === owner?.pid && o?.start === owner?.start)) return;
    this.owners.set(session, [...known, owner]);
  }

  look(): void {
    const { deps } = this;
    if (!deps.reachable()) return deps.end("no command can find it any more");
    const gone = (owners: readonly Owner[]): boolean =>
      owners.length > 0 && owners.every((owner) => owner !== null && !deps.isThere(owner));
    if (gone([...this.owners.values()].flat())) return deps.end("the terminals it was used from are gone");

    const open = new Set(deps.sessions());
    for (const [name, owners] of this.owners) {
      if (open.has(name) && !this.closing.has(name) && gone(owners)) this.close(name);
    }
    if (!this.busy && this.now() - this.lastCall >= deps.idleMs) deps.end("it was not used");
  }

  private close(name: string): void {
    this.closing.add(name);
    const done = (): void => {
      this.closing.delete(name);
      // The name can be used again, from another terminal.
      if (!this.deps.sessions().includes(name)) this.owners.delete(name);
    };
    this.deps.closeSession(name).then(done, done);
  }
}
