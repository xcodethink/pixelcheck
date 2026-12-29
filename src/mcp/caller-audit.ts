/**
 * The two calls of an audit the calling AI does itself, as `audit_url` and
 * `explore_url` share them.
 *
 * The first call replies with an `AuditBrief` and opens nothing. The AI then
 * walks the site with `see` and `act` in the session the brief names, where
 * every call is recorded (session-call.ts). A call with `audit_id` and
 * `verdict` checks the verdict against what was recorded and replies as an
 * audit by a model does, with a report; with `audit_id` alone it replies
 * with the brief again and the steps so far.
 */
import * as path from "node:path";

import { beginAudit, briefOf, type AuditRequest } from "../core/caller-audit/brief.js";
import {
  auditDir,
  CallerAuditError,
  isExpired,
  readAudit,
  refuseExpired,
  saveAudit,
  sessionOf,
  type AuditTool,
  type CallerAudit,
} from "../core/caller-audit/store.js";
import { auditRunOf, checkVerdict, copyEvidence } from "../core/caller-audit/verdict.js";
import { throwIfCallCancelled } from "../core/call-scope.js";
import { getLogger } from "../core/logger.js";
import { ensureReportsGitignore } from "../core/report-dir.js";
import { AuditBriefSchema } from "../core/result-schema.js";
import { CALLER_TAG, claimRunDir, runStamp } from "../core/run-dir.js";
import { browserSessions } from "../core/session/index.js";
import type { AuditRun } from "../core/types.js";
import { saveMcpAuditToHistory } from "./history-save.js";
import { stampedTextResult, type ToolResult } from "./result.js";
import { withNotice } from "./startup.js";

const log = getLogger("mcp.caller-audit");

/** The input-schema entries the two tools share. */
export const AUDIT_ARGS = {
  judge_by: {
    type: "string",
    enum: ["auto", "caller", "model"],
    description: "caller: you, even with a key. model: needs the key.",
  },
  audit_id: { type: "string", description: "From an awaiting_walkthrough reply. Alone: that reply again, with the steps so far." },
  verdict: { type: "object", description: "In that reply's verdict_format." },
} as const;

/** What an audit by a model may spend. */
export const BUDGET_ARG = {
  type: "number",
  description:
    "USD a model may spend; the step under way can go past it. The hard limit is AUDIT_COST_MAX_RUN_USD. Default 2.",
} as const;

/** The reports folder of each tool, the same as for an audit by a model. */
const REPORTS: Record<AuditTool, string> = { audit_url: "./reports/mcp", explore_url: "./reports/mcp-explore" };

const given = (value: unknown): boolean => value !== undefined && value !== null;

/** Whether a call goes on with an audit instead of starting one. */
export function isAuditFollowUp(tool: AuditTool, args: Record<string, unknown>): boolean {
  if (given(args.verdict) && !given(args.audit_id)) {
    throw new CallerAuditError(`\`verdict\` needs the \`audit_id\` of the audit it is about. Call ${tool} with a url to start one.`);
  }
  return given(args.audit_id);
}

function briefReply(audit: CallerAudit): ToolResult {
  return stampedTextResult("AuditBrief", AuditBriefSchema, briefOf(audit));
}

/** Begin an audit and reply with its brief. `request.url` was checked. */
export function startAudit(request: AuditRequest): ToolResult {
  return briefReply(beginAudit(request));
}

/** What a finished audit by the calling AI has to say, for the tool's own reply. */
export interface CallerReport {
  audit: AuditRun;
  report_json: string;
  report_html: string;
  warnings: string[];
}

/** Verdicts being worked on: a second one for the same audit waits for the first. */
const working = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(id: string, work: () => Promise<T>): Promise<T> {
  const before = working.get(id);
  const mine = (async () => {
    await before?.catch(() => undefined);
    return work();
  })();
  working.set(id, mine);
  try {
    return await mine;
  } finally {
    if (working.get(id) === mine) working.delete(id);
  }
}

async function closeSession(audit: CallerAudit): Promise<void> {
  try {
    await browserSessions().close(sessionOf(audit.id));
  } catch (err) {
    // It closes by itself when it is not used.
    log.debug({ err: err instanceof Error ? err.message : String(err) }, "could not close an audit's session");
  }
}

async function writeReport(audit: CallerAudit, verdict: unknown): Promise<CallerReport> {
  const checked = checkVerdict(audit, verdict);
  throwIfCallCancelled();
  const { writeSpaReport } = await import("../core/reporter-spa.js");
  const { writeJsonReport } = await import("../core/reporter.js");
  const root = path.resolve(REPORTS[audit.tool]);
  const { runId, runDir } = claimRunDir(root, runStamp(), CALLER_TAG);
  ensureReportsGitignore(root);
  const run = auditRunOf(audit, checked, { runId, pictures: await copyEvidence(audit, runDir) });
  const warnings = [...audit.interruptions, ...checked.overruled];
  const report_json = writeJsonReport(run, runDir);
  const exploration = audit.tool === "explore_url" ? { goal: audit.goal, criteria: checked.criteria } : undefined;
  const report_html = writeSpaReport(run, runDir, { warnings, exploration });
  const notSaved = await saveMcpAuditToHistory(run);
  if (notSaved) warnings.push(notSaved);
  return { audit: run, report_json, report_html, warnings };
}

/**
 * The reply to a call with `audit_id`. `reply` writes the result as the tool
 * does. A verdict that cannot be used throws, and the audit goes on.
 */
export async function auditFollowUp(
  tool: AuditTool,
  args: Record<string, unknown>,
  reply: (report: CallerReport) => ToolResult,
): Promise<ToolResult> {
  const { id, tool: from } = readAudit(args.audit_id);
  if (from !== tool) throw new CallerAuditError(`Audit ${id} came from ${from}: call ${from} with it, not ${tool}.`);
  return oneAtATime(id, async () => {
    const audit = readAudit(id);
    if (audit.reported) {
      return withNotice(
        reply(audit.reported.result as CallerReport),
        `This audit had its verdict at ${audit.reported.at}. This is that report${given(args.verdict) ? "; the verdict in this call was not used" : ""}.`,
      );
    }
    if (isExpired(audit)) await closeSession(audit);
    refuseExpired(audit);
    if (!given(args.verdict)) return briefReply(audit);
    const report = await writeReport(audit, args.verdict);
    // A step may have been added meanwhile; it is not in the report.
    saveAudit({ ...readAudit(id), reported: { at: new Date().toISOString(), result: report } });
    await closeSession(audit);
    log.info({ audit: auditDir(id), report: report.report_json }, "caller audit reported");
    return reply(report);
  });
}
