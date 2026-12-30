/**
 * The report files of an audit a model did, for `audit_url` and
 * `explore_url`. The audit has been paid for when they are written, so one
 * that cannot be written is left out of the reply, with a warning.
 */

import * as path from "node:path";
import { reportNotWritten } from "../core/report-files.js";
import type { Exploration } from "../core/reporter-spa.js";
import type { AuditRun } from "../core/types.js";
import { saveMcpAuditToHistory } from "./history-save.js";

/**
 * Write the reports of `audit` to `runDir`, with the `warnings` of its run
 * and the goal of an `exploration`, and save it to history. Returns the reports there are, and what could not
 * be saved, one line for each.
 */
export async function saveModelReport(
  audit: AuditRun,
  runDir: string,
  warnings: readonly string[],
  exploration?: Exploration,
): Promise<{ reports: { report_json?: string; report_html?: string }; notSaved: string[] }> {
  const { writeSpaReport } = await import("../core/reporter-spa.js");
  const { writeJsonReport } = await import("../core/reporter.js");
  const reports: { report_json?: string; report_html?: string } = {};
  const notSaved = [
    reportNotWritten(path.join(runDir, "audit.json"), () => {
      reports.report_json = writeJsonReport(audit, runDir);
    }),
    reportNotWritten(path.join(runDir, "audit-explorer.html"), () => {
      reports.report_html = writeSpaReport(audit, runDir, { warnings, exploration });
    }),
    await saveMcpAuditToHistory(audit),
  ];
  return { reports, notSaved: notSaved.filter((why) => why !== undefined) };
}
