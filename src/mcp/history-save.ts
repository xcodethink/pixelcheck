/**
 * Save an audit run made over MCP to the history database that
 * `get_last_report` reads (`./reports/history.db`, where the CLI saves its
 * runs too). `audit_url` and `explore_url` declare that they write
 * history; before this, only the CLI did.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AuditRun } from "../core/types.js";
import { getLogger } from "../core/logger.js";
import { ensureReportsGitignore } from "../core/report-dir.js";

const log = getLogger("mcp.history");

/** The reports root `get_last_report` reads by default. */
export const MCP_HISTORY_ROOT = "./reports";

/**
 * Save `audit` to history. A failure does not fail the audit, whose
 * reports are already written; it is returned as a line for the reply.
 */
export async function saveMcpAuditToHistory(audit: AuditRun): Promise<string | undefined> {
  const root = path.resolve(MCP_HISTORY_ROOT);
  try {
    const { saveAuditToHistory } = await import("../core/history.js");
    // The database holds the audited URLs and issue text. MCP reports go to
    // folders inside this one, which are git-ignored on their own; this
    // folder needs the same, or `git add .` would commit the database.
    fs.mkdirSync(root, { recursive: true });
    ensureReportsGitignore(root);
    saveAuditToHistory(audit, root);
    return undefined;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    log.warn({ err: reason, root }, "could not save the audit to history");
    return `This run was not saved to ${path.join(root, "history.db")} (${reason}), so get_last_report will not return it.`;
  }
}
