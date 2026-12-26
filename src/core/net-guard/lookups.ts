/**
 * The name lookups of one guard scope: at most five seconds each, and one
 * for many requests to the same host.
 *
 * - A lookup that gives no answer in time counts as a name that did not
 *   resolve. Its request to the system goes on (it cannot be stopped, and
 *   Node runs only a few at a time), so a request for the same name joins
 *   it rather than starting another, and gives up when that first one does.
 * - Only public addresses are kept, for 30 seconds, and they are the ones
 *   the guard then connects to. So a name cannot move from there to a
 *   private address meanwhile, and nothing kept depends on the settings or
 *   the port. An address of this machine or a private network is looked up
 *   and judged again for every request.
 */

/** How long a lookup may take. */
export const LOOKUP_LIMIT_MS = 5_000;
/** How long public addresses are used without asking again. */
export const KEEP_MS = 30_000;
/** A page can make up any number of names; the oldest go first. */
const MAX_KEPT = 1_000;

let keepMs = KEEP_MS;
/** Tests of what a name does on its next lookup set this to 0. */
export function _setLookupKeepForTests(ms: number | null): void {
  keepMs = ms ?? KEEP_MS;
}

export class HostLookups {
  private readonly kept = new Map<string, { addresses: readonly string[]; until: number }>();
  private readonly running = new Map<string, { answer: Promise<string[]>; until: number }>();

  /** The public addresses `name` led to within the last 30 seconds. */
  keptAddresses(name: string): readonly string[] | undefined {
    const entry = this.kept.get(name);
    if (!entry) return undefined;
    if (performance.now() < entry.until) return entry.addresses;
    this.kept.delete(name);
    return undefined;
  }

  /** Keep `addresses`, which were judged public, for `name`. */
  keep(name: string, addresses: readonly string[]): void {
    this.kept.delete(name);
    this.kept.set(name, { addresses, until: performance.now() + keepMs });
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
  }

  /** The addresses `ask` gives for `name`; rejects when it fails or takes too long. */
  async resolve(name: string, ask: (name: string) => Promise<string[]>): Promise<string[]> {
    let lookup = this.running.get(name);
    if (!lookup) {
      const started = { answer: ask(name), until: performance.now() + LOOKUP_LIMIT_MS };
      const ended = (): void => {
        if (this.running.get(name) === started) this.running.delete(name);
      };
      started.answer.then(ended, ended);
      this.running.set(name, started);
      lookup = started;
    }
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      const left = Math.max(0, lookup.until - performance.now());
      timer = setTimeout(() => reject(new Error(`looking up ${name} took longer than ${LOOKUP_LIMIT_MS} ms`)), left);
    });
    try {
      return await Promise.race([lookup.answer, late]);
    } finally {
      clearTimeout(timer);
    }
  }
}
