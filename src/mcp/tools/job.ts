/**
 * `job_status` and `job_cancel` — a call that replied before it was done
 * (src/mcp/job-calls.ts): how far it is, its result, and how to stop it.
 *
 * Both take the id from that reply, also in another conversation or after the
 * server was started again: the records are files (src/core/jobs/store.ts).
 */
import { processJobs, type JobView } from "../../core/jobs/runner.js";
import { isFinal } from "../../core/jobs/store.js";
import { JOB_WAIT_MS } from "../bounded-args.js";
import { jobReply } from "../job-calls.js";
import type { ToolDefinition } from "../registry.js";
import type { ToolContent } from "../result.js";

const JOB_ID = { job_id: { type: "string" } };

const shared = {
  kind: "meta",
  resultSchema: "JobResult",
  cacheable: false,
  costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
  requires: { apiKeys: [], browser: false },
  strictArgs: true,
} satisfies Partial<ToolDefinition<ToolContent>>;

export const jobStatusTool: ToolDefinition<ToolContent> = {
  ...shared,
  name: "job_status",
  description:
    "How far a call is that replied with a job_id (run_tests; audit_url, explore_url, diagnose with a model), and its reply once it is done. " +
    "status interrupted: its server ended first; you get what it had found.",
  inputSchema: {
    type: "object",
    properties: {
      ...JOB_ID,
      wait_ms: { type: "integer", description: `Wait this long for it to end, at most ${JOB_WAIT_MS.max}. Default 0.` },
    },
    required: ["job_id"],
  },
  sideEffects: ["fs_reads"],
  handler: async (args) => jobReply(await processJobs().read(args.job_id, typeof args.wait_ms === "number" ? args.wait_ms : 0)),
};

/** What came of the request, before what the job's state means. */
function outcome({ record, asked }: JobView & { asked: boolean }): string | undefined {
  if (!asked) return "It was over before, so nothing was stopped.";
  if (!isFinal(record.state)) return "It was asked to stop, and is still at the step it was at. Ask job_status whether it has ended.";
  return record.state === "cancelled" ? undefined : "It ended before the request reached it.";
}

export const jobCancelTool: ToolDefinition<ToolContent> = {
  ...shared,
  name: "job_cancel",
  description: "Stop a job: the step it is at ends, its browsers close, and no more model calls are made. Returns what it had found.",
  inputSchema: { type: "object", properties: JOB_ID, required: ["job_id"] },
  sideEffects: ["fs_reads", "state_changing"],
  annotations: { destructiveHint: true, openWorldHint: false },
  handler: async (args) => {
    const view = await processJobs().cancel(args.job_id);
    return jobReply(view, outcome(view));
  },
};
