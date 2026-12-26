/**
 * Long tool calls that reply before they are done.
 *
 * Some clients give up on a call after 60 seconds. What it had found was then
 * lost, and what it had spent as well. So a call that may take minutes and is
 * not done after {@link FIRST_REPLY_MS} replies with the id of a job, and its
 * work goes on; `job_status` has the result later, and `job_cancel` stops it.
 * A call that is done in time replies as it always did, and leaves no record.
 *
 * Which calls: `run_tests`, and `audit_url`, `explore_url` and `diagnose` when
 * a model does the work. Without a key those three reply at once with what the
 * calling AI has to do. `see` and `act` never go on by themselves: what a
 * page looks like is of use only now, and the next step depends on it.
 * `wait: true` in the call turns this off.
 *
 * The work keeps what it was started with: its cost run, its network guard,
 * its place among the calls that open pages, its time limit. Only its cancel
 * signal is the job's own, because the client's belongs to the reply.
 */

import { processJobs, type Jobs, type JobView } from "../core/jobs/runner.js";
import { isFinal, type JobState } from "../core/jobs/store.js";
import { whoJudges } from "../core/judgement/request.js";
import { JobResultSchema, type JobResult } from "../core/result-schema.js";
import type { ToolCallContext } from "./registry.js";
import { stampedTextResult, type ToolContent, type ToolResult } from "./result.js";

/** When a long call replies at the latest, from its arrival: before a client that waits a minute gives up. */
export const FIRST_REPLY_MS = 45_000;

/** The argument that turns this off, for the schema of a tool whose calls can become jobs. */
export const WAIT_ARG = {
  wait: {
    type: "boolean",
    description: `true: no reply before it is done. Default: after ${FIRST_REPLY_MS / 1000} s, a job_id for job_status.`,
  },
} as const;

const given = (value: unknown): boolean => value !== undefined && value !== null;

/** Whether a model does the work of a call to a judging tool; false for the second call of a caller that did it itself. */
function modelWorks(args: Record<string, unknown>): boolean {
  return !given(args.judgement_id) && !given(args.audit_id) && whoJudges(args.judge_by) === "model";
}

const LONG_CALLS: Record<string, (args: Record<string, unknown>) => boolean> = {
  run_tests: () => true,
  audit_url: modelWorks,
  explore_url: modelWorks,
  diagnose: modelWorks,
};

/** Whether a call to `tool` with `args` may go on after its first reply. */
export function mayBecomeJob(tool: string, args: Record<string, unknown>): boolean {
  return args.wait !== true && Object.hasOwn(LONG_CALLS, tool) && LONG_CALLS[tool]!(args);
}

const ASK_AGAIN = `call job_status with this job_id; wait_ms: ${FIRST_REPLY_MS} has it wait for the end. job_cancel stops the job`;

/** What a job's state means for the one who asks, and what to do next. */
const MEANING: Record<JobState, (job: JobView["record"]) => string> = {
  queued: () => `It waits for a place: 4 calls that open pages run at once. To see how it goes, ${ASK_AGAIN}.`,
  running: () => `Not done yet. To see how it goes, ${ASK_AGAIN}.`,
  completed: ({ tool }) => `Done. The reply of ${tool} follows.`,
  failed: ({ tool }) => `${tool} failed. Its reply follows.`,
  cancelled: () => "Stopped, because job_cancel asked for it. What it had done on the site by then is done.",
  interrupted: ({ tool }) =>
    "The PixelCheck process that ran it ended first, so there is no result. It was not run again, which could have spent money or sent a form twice. " +
    `What it had done on the site by then is done. Call ${tool} again if you still need it.`,
};

/** What a reply says about a job. With `message`, that comes before what the state means. */
export function jobResult({ record, ownerUnknown, unsaved }: JobView, message?: string): JobResult {
  return {
    status: record.state,
    job_id: record.id,
    tool: record.tool,
    done: record.done,
    total: record.total,
    ...(record.doing === null ? {} : { doing: record.doing }),
    started_at: record.started_at,
    updated_at: record.updated_at,
    cost_usd: record.cost_usd,
    // A call that replied has said it all.
    ...(record.partial === null || record.reply !== null ? {} : { partial: record.partial }),
    message: [
      ...(message === undefined ? [] : [message]),
      ...(ownerUnknown
        ? [`Whether the process that runs it is still there cannot be told from here; it last wrote at ${record.updated_at}.`]
        : []),
      MEANING[record.state](record),
      ...((record.state === "interrupted" || record.state === "cancelled") && record.tool !== "run_tests"
        ? ["cost_usd has the model calls that ended, not one that was under way."]
        : []),
      ...(unsaved === undefined || isFinal(record.state)
        ? []
        : [`Its record could not be written (${unsaved}), so only this server knows about it: ask before it ends.`]),
    ].join(" "),
  } as JobResult;
}

/** The reply about a job, followed by the reply of its call when there is one. */
export function jobReply(view: JobView, message?: string): ToolResult<ToolContent> {
  const about = stampedTextResult("JobResult", JobResultSchema, jobResult(view, message));
  const { reply } = view.record;
  if (reply === null) return about;
  return {
    content: [...about.content, ...(reply.content as ToolContent[])],
    ...(reply.isError === undefined ? {} : { isError: reply.isError }),
  };
}

export interface JobOptions {
  jobs?: Jobs;
  firstReplyMs?: number;
}

/**
 * Do `work`, the whole of a call to `tool`, and reply with what it returns,
 * or, when it takes too long, with the job it goes on as.
 */
export async function answerInTime(
  tool: string,
  ctx: ToolCallContext,
  work: (ctx: ToolCallContext) => Promise<ToolResult<ToolContent>>,
  { jobs = processJobs(), firstReplyMs = FIRST_REPLY_MS }: JobOptions = {},
): Promise<ToolResult<ToolContent>> {
  const job = jobs.begin(tool);
  const onCancel = (): void => job.abandon(ctx.signal.reason);
  if (ctx.signal.aborted) onCancel();
  ctx.signal.addEventListener("abort", onCancel, { once: true });
  let replied = false;
  const working = job.run(() =>
    work({
      ...ctx,
      signal: job.signal,
      // A request that has its reply takes no more reports.
      sendProgress: async (...report) => (replied ? undefined : ctx.sendProgress(...report)),
    }),
  );
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), firstReplyMs)));
    const first = await Promise.race([working, late]);
    if (first !== "late") return first;
    // Done or cancelled at the last moment: that is the reply.
    if (job.over || ctx.signal.aborted) return await working;
    replied = true;
    job.keep();
    working.catch(() => undefined);
    return jobReply(job.view(), `Not done after ${firstReplyMs / 1000} s, so it goes on as a job.`);
  } finally {
    clearTimeout(timer);
    ctx.signal.removeEventListener("abort", onCancel);
  }
}
