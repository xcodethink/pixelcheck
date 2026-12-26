/**
 * The jobs this process runs, and questions about any job.
 *
 * A tool call that may take minutes is run as a {@link Job}. Until its first
 * reply it is an ordinary call: nothing is written, and the client's cancel
 * stops it. From `keep()` on it has a record other calls can ask for by its
 * id (store.ts), and what stops it is `cancel()`, or the end of this process.
 *
 * What is asked and what happens can meet:
 * - Whichever comes first counts. A cancel that finds the work done changes
 *   nothing, and the result stays; a result that comes in after a cancel is
 *   dropped, because the page it is about was closed under it.
 * - A cancel answers when the work has stopped and its browsers are gone.
 *   Until then the job still runs, and says that it is stopping.
 * - Any number of calls can ask about a job at the same time. They read, so
 *   they all get the same.
 * - A job of another process is asked to stop through a file that process
 *   looks for.
 */

import { cancelledBrowsersClosed } from "../browser/close-on-cancel.js";
import { isCallCancelled, settlesWithin } from "../call-scope.js";
import { describeError } from "../error-text.js";
import { getLogger } from "../logger.js";
import { ownIdentity } from "../process-identity.js";
import { withProgressListener, type Progress, type ProgressListener } from "./progress.js";
import {
  cancelRequested,
  checkedJobId,
  isFinal,
  newJobRecord,
  readJob,
  requestCancel,
  saveJob,
  type JobRecord,
  type JobReply,
  type StoredJob,
} from "./store.js";

const log = getLogger("jobs");

/** How often a job looks whether another process wants it stopped, and how often a job of another process is looked at. */
const LOOK_EVERY_MS = 500;

/** How long a cancel waits for the work to stop. Longer than a stopped call is waited for (call-scope.ts), and the browsers after it. */
export const CANCEL_WAIT_MS = 20_000;

/** What is known about a job. */
export interface JobView extends StoredJob {
  /** Why its record could not be written, if so: it is then known to this process only. */
  unsaved?: string;
}

/** One tool call that may go on after its first reply. */
export class Job implements ProgressListener {
  private readonly record: JobRecord;
  private readonly stop = new AbortController();
  /** Resolves when the job is over. Never rejects. */
  readonly ended: Promise<void>;
  private markEnded!: () => void;
  /** Settles when the work has stopped, which can be after the job is over. */
  private work: Promise<unknown> = Promise.resolve();
  private cancelled = false;
  private kept = false;
  private unsaved: string | undefined;
  private watch: NodeJS.Timeout | undefined;

  constructor(
    tool: string,
    private readonly live: Map<string, Job>,
  ) {
    this.record = newJobRecord(tool, ownIdentity());
    this.ended = new Promise((resolve) => (this.markEnded = resolve));
  }

  /** Stops the work: the cancel signal of the call. */
  get signal(): AbortSignal {
    return this.stop.signal;
  }

  get over(): boolean {
    return isFinal(this.record.state);
  }

  view(): JobView {
    return { record: structuredClone(this.record), ownerUnknown: false, ...(this.unsaved === undefined ? {} : { unsaved: this.unsaved }) };
  }

  /** Do the work of the call, and record how it ended. */
  run<R extends JobReply>(work: () => Promise<R>): Promise<R> {
    const running = withProgressListener(this, work).then(
      async (reply) => {
        if (this.stop.signal.aborted) await cancelledBrowsersClosed();
        this.complete(reply);
        return reply;
      },
      (err: unknown) => {
        this.complete({ content: [{ type: "text", text: describeError(err) }], isError: true });
        throw err;
      },
    );
    this.work = running.catch(() => undefined);
    return running;
  }

  started(): void {
    if (this.over) return;
    this.record.state = "running";
    this.save();
  }

  progress({ done, total, doing, partial }: Progress): void {
    if (this.over) return;
    if (done !== undefined) this.record.done = done;
    if (total !== undefined) this.record.total = total;
    if (doing !== undefined && !this.cancelled) this.record.doing = doing;
    if (partial !== undefined) this.record.partial = { ...this.record.partial, ...partial };
    this.save();
  }

  spent(usd: number): void {
    if (this.over || !Number.isFinite(usd)) return;
    this.record.cost_usd += usd;
    this.save();
  }

  /** The client gave up on a call that has not replied yet. */
  abandon(reason: unknown): void {
    this.stop.abort(reason);
  }

  /** The call replies now and goes on: from here on it can be asked for by its id. */
  keep(): void {
    this.kept = true;
    this.live.set(this.record.id, this);
    this.save();
    this.watch = setInterval(() => {
      if (cancelRequested(this.record.id)) this.cancel();
    }, LOOK_EVERY_MS);
    this.watch.unref();
  }

  /** Stop the work. The job is over when the work has ended. */
  cancel(): void {
    if (this.over || this.cancelled) return;
    this.cancelled = true;
    this.record.doing = "stopping";
    this.save();
    this.stop.abort("job_cancel stopped it");
  }

  /** This process ends, and the job with it. Written at once: there may be no time to wait until the work has stopped. */
  async interrupt(): Promise<void> {
    if (!this.over) {
      this.finish("interrupted");
      this.stop.abort("the server ended");
    }
    await this.work;
  }

  private complete(reply: JobReply): void {
    if (this.over) return;
    if (!this.cancelled) this.record.reply = reply;
    this.finish(this.cancelled ? "cancelled" : reply.isError ? "failed" : "completed");
  }

  private finish(state: JobRecord["state"]): void {
    this.record.state = state;
    this.record.doing = null;
    clearInterval(this.watch);
    this.save();
    // A result that is on file is read from there; one that is not stays here.
    if (this.unsaved === undefined) this.live.delete(this.record.id);
    this.markEnded();
  }

  private save(): void {
    if (!this.kept) return;
    this.record.updated_at = new Date().toISOString();
    try {
      saveJob(this.record);
      this.unsaved = undefined;
    } catch (err) {
      if (this.unsaved === undefined) log.warn({ err: String(err), job: this.record.id }, "the record of a job cannot be written");
      this.unsaved = err instanceof Error ? err.message : String(err);
    }
  }
}

/** The jobs of this process, and the records of all. */
export class Jobs {
  private readonly live = new Map<string, Job>();

  /** A tool call that may become a job. */
  begin(tool: string): Job {
    return new Job(tool, this.live);
  }

  /** What is known about the job `id`, once it is over or `waitMs` have passed. */
  async read(id: unknown, waitMs = 0): Promise<JobView> {
    const known = checkedJobId(id);
    const until = performance.now() + waitMs;
    const own = this.live.get(known);
    if (own) {
      await settlesWithin(own.ended, waitMs);
      return own.view();
    }
    for (;;) {
      const view = await readJob(known);
      const left = until - performance.now();
      if (isFinal(view.record.state) || left <= 0 || isCallCancelled()) return view;
      await new Promise((resolve) => setTimeout(resolve, Math.min(LOOK_EVERY_MS, left)));
    }
  }

  /**
   * Stop the job `id`. Returns when it is over, or when it has not ended
   * within `waitMs`. `asked` is false when it was over before.
   */
  async cancel(id: unknown, waitMs: number = CANCEL_WAIT_MS): Promise<JobView & { asked: boolean }> {
    const known = checkedJobId(id);
    const own = this.live.get(known);
    if (own) {
      const asked = !own.over;
      own.cancel();
      await settlesWithin(own.ended, waitMs);
      return { ...own.view(), asked };
    }
    const view = await readJob(known);
    if (isFinal(view.record.state)) return { ...view, asked: false };
    requestCancel(known);
    return { ...(await this.read(known, waitMs)), asked: true };
  }

  /** This process ends, and with it its jobs. Resolves when their work has stopped. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.live.values()].map((job) => job.interrupt()));
  }
}

let jobs: Jobs | undefined;

/** The jobs of this process. */
export function processJobs(): Jobs {
  jobs ??= new Jobs();
  return jobs;
}
