/**
 * The records of jobs: tool calls that go on after their first reply.
 *
 *   <home>/jobs/<id>/state.json   how far it has got, then its result
 *   <home>/jobs/<id>/cancel       another process wants it stopped
 *
 * Only the process that runs a job writes its record, with one exception:
 * once that process is gone, whoever looks writes that the job was
 * interrupted. A record is written under another name first and then renamed,
 * so a reader finds the old one or the new one, never half of one, also when
 * the writer is killed. A job in a final state is not written again.
 *
 * The process that runs a job is looked up at every reading, because nobody
 * can write that a process was killed. An interrupted job is not run again:
 * that would spend the money, and send the forms of the page, twice.
 *
 * Folders are pruned with the other artifacts (artifacts-prune.ts).
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { defaultArtifactDir, JOB_DIR_NAME } from "../artifacts-prune.js";
import { quickState, stillRunning, type ProcessIdentity } from "../process-identity.js";

const JOB_SCHEMA_VERSION = "1.0.0";

/**
 * - `queued`: it waits for a place among the calls that open pages.
 * - `running`
 * - `completed`: the call did its work; `reply` is what it replied.
 * - `failed`: so is it, but the reply is an error.
 * - `cancelled`: it was stopped because someone asked.
 * - `interrupted`: the process that ran it ended first.
 */
export type JobState = "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

/** The reply of a tool call, as the client would have got it. */
export interface JobReply {
  content: unknown[];
  isError?: boolean;
}

export interface JobRecord {
  schema_version: string;
  id: string;
  tool: string;
  state: JobState;
  /** The process that runs it. */
  owner: ProcessIdentity;
  started_at: string;
  /** When the record was last written. */
  updated_at: string;
  done: number;
  total: number | null;
  doing: string | null;
  /** What it had found by then; kept when the job ends without a reply. */
  partial: Record<string, unknown> | null;
  /** The model calls that ended, in USD. */
  cost_usd: number;
  reply: JobReply | null;
}

/** A job that cannot be asked about: a bad id, or one there is no record of. */
export class JobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobError";
  }
}

export function isFinal(state: JobState): boolean {
  return state !== "queued" && state !== "running";
}

export function newJobId(): string {
  return `j-${randomBytes(6).toString("hex")}`;
}

function jobDir(id: string): string {
  return path.join(defaultArtifactDir("jobs"), id);
}

const stateFile = (id: string): string => path.join(jobDir(id), "state.json");
const cancelFile = (id: string): string => path.join(jobDir(id), "cancel");

/** A new record, not written yet. */
export function newJobRecord(tool: string, owner: ProcessIdentity, now = new Date()): JobRecord {
  const at = now.toISOString();
  return {
    schema_version: JOB_SCHEMA_VERSION,
    id: newJobId(),
    tool,
    state: "queued",
    owner,
    started_at: at,
    updated_at: at,
    done: 0,
    total: null,
    doing: null,
    partial: null,
    cost_usd: 0,
    reply: null,
  };
}

/** Windows refuses to replace a file while another program has it open, which here is for a moment. */
function replaceFile(from: string, to: string): void {
  for (let triesLeft = 20; ; triesLeft--) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const inUse = ["EPERM", "EACCES", "EBUSY"].includes((err as NodeJS.ErrnoException).code ?? "");
      if (process.platform !== "win32" || !inUse || triesLeft === 0) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** Write the whole record. Throws when that cannot be done; the record before it is then still there. */
export function saveJob(record: JobRecord): void {
  fs.mkdirSync(jobDir(record.id), { recursive: true, mode: 0o700 });
  const file = stateFile(record.id);
  // One name for each process: a killed writer leaves one draft at most, and it goes with the folder.
  const draft = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(draft, JSON.stringify(record), { mode: 0o600 });
    replaceFile(draft, file);
  } catch (err) {
    fs.rmSync(draft, { force: true });
    throw err;
  }
}

/** The record as it is on file. Throws a {@link JobError} when there is none. */
function loadJob(id: string): JobRecord {
  let text: string;
  try {
    text = fs.readFileSync(stateFile(id), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    throw new JobError(`There is no job ${id}. A job_id is in the reply of a call that was not done in time; old jobs are deleted.`);
  }
  try {
    return JSON.parse(text) as JobRecord;
  } catch {
    // Not from a killed writer (see above): the disk was full, or the machine lost power.
    throw new JobError(`The record of job ${id} is damaged, so nothing is known about it.`);
  }
}

/** `id` when it has the form of a job's id. It becomes the name of a folder, so nothing else is let through. */
export function checkedJobId(id: unknown): string {
  if (typeof id !== "string" || !JOB_DIR_NAME.test(id)) {
    throw new JobError("`job_id` must be the one a reply gave: j- and 12 characters (0-9, a-f).");
  }
  return id;
}

/** Whether the process that runs a job is gone; "unknown" when that cannot be told from here. */
async function ownerGone(owner: ProcessIdentity): Promise<boolean | "unknown"> {
  if (quickState(owner) === "gone") return true;
  const running = await stillRunning(owner);
  return running === "unknown" ? "unknown" : running === "no";
}

export interface StoredJob {
  record: JobRecord;
  /** The job is not over, and it cannot be told whether the process that runs it is still there. */
  ownerUnknown: boolean;
}

/** The job `id`, whose process may have ended since the record was written. */
export async function readJob(id: string): Promise<StoredJob> {
  const record = loadJob(id);
  if (isFinal(record.state)) return { record, ownerUnknown: false };
  const gone = await ownerGone(record.owner);
  if (gone !== true) return { record, ownerUnknown: gone === "unknown" };
  // It may have finished between the two looks. From here on it writes nothing more.
  const last = loadJob(id);
  if (isFinal(last.state)) return { record: last, ownerUnknown: false };
  // `updated_at` stays: it says when the job was last heard of.
  const interrupted: JobRecord = { ...last, state: "interrupted", doing: null };
  try {
    saveJob(interrupted);
  } catch {
    // A folder that cannot be written to: the next one to look comes to the same.
  }
  return { record: interrupted, ownerUnknown: false };
}

/** Ask the process that runs the job `id` to stop it. */
export function requestCancel(id: string): void {
  fs.writeFileSync(cancelFile(id), "", { mode: 0o600 });
}

/** Whether another process asked for that. */
export function cancelRequested(id: string): boolean {
  return fs.existsSync(cancelFile(id));
}
