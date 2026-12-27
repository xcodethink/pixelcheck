/**
 * History — SQLite-backed audit history for trend tracking.
 *
 * Stores structured summaries of every audit run so the HTML report can
 * embed trend charts and the CLI can gate on quality thresholds.
 *
 * Schema:
 *   audit_runs        — one row per run (summary stats)
 *   dimension_scores   — one row per (run, persona, scenario, dimension)
 *   issues_history     — one row per issue
 *
 * Uses better-sqlite3 for synchronous, zero-config local storage.
 *
 * A file that cannot be opened or read is reported with a HistoryFileError,
 * whose message names the file and says what to do. Saving a run moves a
 * file that is not a readable database aside and starts a new one.
 */

import * as path from "node:path";
import * as fs from "node:fs";
import type Database from "better-sqlite3";
import { MigrationVersionError, openManagedDatabase, type Migration } from "./db-migrate.js";
import { errorText, fileIdOf, isCorruptDatabaseError, setAsideCorruptFile } from "./db-fallback.js";
import { getLogger } from "./logger.js";
import type { AuditRun } from "./types.js";
import { RESULT_SCHEMA_VERSION } from "./result-schema.js";
import { averageUnitScore, isRunScored } from "./unit-score.js";

/**
 * Schema migrations. The PRAGMA user_version pragma tracks which have run.
 * Distinct from the result schema's SemVer string (`RESULT_SCHEMA_VERSION`).
 */
const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: "initial schema (audit_runs, dimension_scores, issues_history)",
    up: `
      CREATE TABLE IF NOT EXISTS audit_runs (
        id              TEXT PRIMARY KEY,
        tag             TEXT,
        project_name    TEXT NOT NULL,
        base_url        TEXT NOT NULL,
        started_at      TEXT NOT NULL,
        finished_at     TEXT NOT NULL,
        duration_ms     INTEGER NOT NULL,
        total_cost_usd  REAL NOT NULL DEFAULT 0,
        total_units     INTEGER NOT NULL DEFAULT 0,
        pass_count      INTEGER NOT NULL DEFAULT 0,
        warn_count      INTEGER NOT NULL DEFAULT 0,
        fail_count      INTEGER NOT NULL DEFAULT 0,
        total_issues    INTEGER NOT NULL DEFAULT 0,
        critical_issues INTEGER NOT NULL DEFAULT 0,
        overall_score   REAL NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS dimension_scores (
        run_id       TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
        persona_id   TEXT NOT NULL,
        scenario_id  TEXT NOT NULL,
        dimension    TEXT NOT NULL,
        score        REAL NOT NULL,
        PRIMARY KEY (run_id, persona_id, scenario_id, dimension)
      );

      CREATE TABLE IF NOT EXISTS issues_history (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id      TEXT NOT NULL REFERENCES audit_runs(id) ON DELETE CASCADE,
        severity    TEXT NOT NULL,
        dimension   TEXT,
        description TEXT NOT NULL,
        step_id     TEXT,
        recommendation TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_scores_run ON dimension_scores(run_id);
      CREATE INDEX IF NOT EXISTS idx_scores_dimension ON dimension_scores(dimension);
      CREATE INDEX IF NOT EXISTS idx_issues_run ON issues_history(run_id);
      CREATE INDEX IF NOT EXISTS idx_runs_project ON audit_runs(project_name);
      CREATE INDEX IF NOT EXISTS idx_runs_started ON audit_runs(started_at);
    `,
  },
  {
    version: 2,
    // record the result schema version each row was written under.
    // Backfilled to '1.0.0' for legacy rows; producers stamp current
    // RESULT_SCHEMA_VERSION on new inserts. Default lets ad-hoc INSERTs skip
    // the column without errors.
    description: "add audit_runs.schema_version",
    up: `ALTER TABLE audit_runs ADD COLUMN schema_version TEXT NOT NULL DEFAULT '1.0.0';`,
  },
];

const log = getLogger("history");

/**
 * The history database could not be opened or read. The message names the
 * file and says what to do; `cause` is the error SQLite or the opening
 * raised.
 */
export class HistoryFileError extends Error {
  readonly filePath: string;

  constructor(filePath: string, err: unknown) {
    // What to do comes before the file's path, which can be long: an MCP
    // error reply keeps only the start of the message.
    const message = isCorruptDatabaseError(err)
      ? `The audit history is not a readable SQLite database. Move it aside or delete it; the next audit run starts a new one. File: ${filePath}`
      : err instanceof MigrationVersionError
        ? `The audit history was written by a newer version of PixelCheck. Read it with that version, or move it aside to start a new history. File: ${filePath}`
        : `Could not use the audit history: check that the file can be read and written, or try again when no other process is using it. File: ${filePath} (${errorText(err)})`;
    super(message, { cause: err });
    this.name = "HistoryFileError";
    this.filePath = filePath;
  }
}

function openDb(dbPath: string): Database.Database {
  try {
    return openManagedDatabase({
      dbPath,
      migrations: MIGRATIONS,
      foreignKeys: true,
    });
  } catch (err) {
    throw new HistoryFileError(dbPath, err);
  }
}

/** `err` as a HistoryFileError naming `dbPath` when SQLite raised it. */
function fileError(dbPath: string, err: unknown): unknown {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_") ? new HistoryFileError(dbPath, err) : err;
}

/**
 * Save an audit run to the history database. A file that is not a readable
 * database, or is damaged, is moved aside to `history.db.corrupt-<time>`
 * and the run saved to a new one. Any other file that cannot be used, such
 * as one a newer version wrote, is left as it is and a HistoryFileError
 * thrown: callers carry on without saving.
 */
export function saveAuditToHistory(
  audit: AuditRun,
  reportsDir: string,
): void {
  const dbPath = path.join(reportsDir, "history.db");
  for (let attempt = 0; ; attempt++) {
    const fileId = fileIdOf(dbPath);
    try {
      writeAuditRun(audit, dbPath);
      return;
    } catch (err) {
      if (attempt === 0 && isCorruptDatabaseError(err) && setAsideCorruptFile(dbPath, fileId, err, log, "history")) {
        continue;
      }
      throw err;
    }
  }
}

function writeAuditRun(audit: AuditRun, dbPath: string): void {
  const db = openDb(dbPath);

  try {
    // The average of the scored units. A unit that was not scored is left
    // out, not counted as 0; a run with no scored unit stores 0, and has no
    // dimension scores (see unit-score.ts).
    const overallScore = averageUnitScore(audit.results).average ?? 0;

    const insertRun = db.prepare(`
      INSERT OR REPLACE INTO audit_runs
        (id, tag, project_name, base_url, started_at, finished_at,
         duration_ms, total_cost_usd, total_units, pass_count, warn_count,
         fail_count, total_issues, critical_issues, overall_score,
         schema_version)
      VALUES
        (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertScore = db.prepare(`
      INSERT OR REPLACE INTO dimension_scores
        (run_id, persona_id, scenario_id, dimension, score)
      VALUES (?, ?, ?, ?, ?)
    `);

    const insertIssue = db.prepare(`
      INSERT INTO issues_history
        (run_id, severity, dimension, description, step_id, recommendation)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const transaction = db.transaction(() => {
      // Insert run summary
      insertRun.run(
        audit.run_id,
        audit.run_id.split("_").slice(2).join("_") || null,
        audit.project_name,
        audit.base_url,
        audit.started_at,
        audit.finished_at,
        audit.duration_ms,
        audit.summary.total_cost_usd,
        audit.summary.total,
        audit.summary.pass,
        audit.summary.pass_with_issues,
        audit.summary.fail,
        audit.summary.total_issues,
        audit.summary.critical_issues,
        overallScore,
        audit.schema_version ?? RESULT_SCHEMA_VERSION,
      );

      // Insert per-unit dimension scores
      for (const result of audit.results) {
        for (const score of result.scores) {
          insertScore.run(
            audit.run_id,
            result.persona_id,
            result.scenario_id,
            score.dimension,
            score.score,
          );
        }

        // Insert issues
        for (const issue of result.issues) {
          insertIssue.run(
            audit.run_id,
            issue.severity,
            issue.dimension ?? null,
            issue.description,
            issue.step_id ?? null,
            issue.recommendation,
          );
        }
      }
    });

    transaction();
  } catch (err) {
    throw fileError(dbPath, err);
  } finally {
    db.close();
  }
}

/**
 * A compact summary of a historical audit run for trend display.
 */
export interface HistoryEntry {
  id: string;
  tag: string | null;
  projectName: string;
  startedAt: string;
  durationMs: number;
  totalCostUsd: number;
  totalUnits: number;
  passCount: number;
  warnCount: number;
  failCount: number;
  totalIssues: number;
  criticalIssues: number;
  overallScore: number;
  /** Average score per dimension across all units in this run */
  dimensionAverages: Record<string, number>;
  /** Result schema version this row was written under. */
  schemaVersion?: string;
}

/**
 * What a numeric column holds, or NaN when it is not a number. SQLite keeps
 * text written to such a column as text; a caller that shows or adds these
 * values must not get text where the type says number.
 */
function storedNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

/**
 * Load the N most recent audit runs for a project (or all projects).
 *
 * With `persona`, the runs that scored that persona, with its scores in
 * place of the averages over all personas. The other numbers stay those of
 * the whole run: they were not kept for each persona.
 */
export function loadHistory(
  reportsDir: string,
  opts?: { limit?: number; project?: string; persona?: string },
): HistoryEntry[] {
  const dbPath = path.join(reportsDir, "history.db");
  if (!fs.existsSync(dbPath)) return [];

  const db = openDb(dbPath);
  try {
    const limit = opts?.limit ?? 20;
    const project = opts?.project;
    const persona = opts?.persona;

    const only = [
      ...(project ? ["project_name = @project"] : []),
      ...(persona ? ["id IN (SELECT run_id FROM dimension_scores WHERE persona_id = @persona)"] : []),
    ];
    const rows = db
      .prepare(
        `SELECT * FROM audit_runs ${only.length > 0 ? `WHERE ${only.join(" AND ")}` : ""} ORDER BY started_at DESC LIMIT @limit`,
      )
      .all({ limit, ...(project ? { project } : {}), ...(persona ? { persona } : {}) }) as any[];

    const scoreSql = db.prepare(`
      SELECT dimension, AVG(score) as avg_score
      FROM dimension_scores
      WHERE run_id = @run ${persona ? "AND persona_id = @persona" : ""}
      GROUP BY dimension
    `);
    // As a unit's score is the mean of its dimensions, and a run's the mean of its units.
    const personaScoreSql = db.prepare(`
      SELECT AVG(unit) FROM (
        SELECT AVG(score) AS unit FROM dimension_scores
        WHERE run_id = ? AND persona_id = ? GROUP BY scenario_id
      )
    `).pluck();

    return rows.map((row) => {
      const dimRows = scoreSql.all({ run: row.id, ...(persona ? { persona } : {}) }) as Array<{
        dimension: string;
        avg_score: number;
      }>;
      const dimensionAverages: Record<string, number> = {};
      for (const d of dimRows) {
        dimensionAverages[d.dimension] = Math.round(d.avg_score * 10) / 10;
      }

      return {
        id: row.id,
        tag: row.tag,
        projectName: row.project_name,
        startedAt: String(row.started_at),
        durationMs: storedNumber(row.duration_ms),
        totalCostUsd: storedNumber(row.total_cost_usd),
        totalUnits: storedNumber(row.total_units),
        passCount: storedNumber(row.pass_count),
        warnCount: storedNumber(row.warn_count),
        failCount: storedNumber(row.fail_count),
        totalIssues: storedNumber(row.total_issues),
        criticalIssues: storedNumber(row.critical_issues),
        overallScore: storedNumber(persona ? personaScoreSql.get(row.id, persona) : row.overall_score),
        dimensionAverages,
        schemaVersion: row.schema_version ?? undefined,
      };
    });
  } catch (err) {
    throw fileError(dbPath, err);
  } finally {
    db.close();
  }
}

/**
 * Compare two audit runs and return a structured diff.
 */
export interface RunDiff {
  runA: HistoryEntry;
  runB: HistoryEntry;
  /** 0 when either run was not scored (no unit in it had a score). */
  scoreDelta: number;
  costDelta: number;
  durationDelta: number;
  issuesDelta: number;
  dimensionDeltas: Record<string, number>;
  newIssues: Array<{ severity: string; description: string }>;
  resolvedIssues: Array<{ severity: string; description: string }>;
}

/**
 * Distinct project names that appear in the history database.
 *
 * Used to turn "no history" into a useful message. `--project` on `history`
 * and `trends` filters by project *name*, while `run` and `init` take a project
 * *directory* — so the natural sequence of copying the path from one command to
 * the next produces an empty result with nothing to suggest why.
 */
export function listHistoryProjects(reportsDir: string): string[] {
  const dbPath = path.join(reportsDir, "history.db");
  if (!fs.existsSync(dbPath)) return [];
  const db = openDb(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT project_name FROM audit_runs ORDER BY project_name`,
      )
      .all() as Array<{ project_name: string }>;
    return rows.map((r) => r.project_name);
  } catch (err) {
    throw fileError(dbPath, err);
  } finally {
    db.close();
  }
}

/** The ids of the personas that runs in the history scored, of one project or all. */
export function listHistoryPersonas(reportsDir: string, project?: string): string[] {
  const dbPath = path.join(reportsDir, "history.db");
  if (!fs.existsSync(dbPath)) return [];
  const db = openDb(dbPath);
  try {
    return db
      .prepare(
        `SELECT DISTINCT persona_id FROM dimension_scores
         ${project ? "WHERE run_id IN (SELECT id FROM audit_runs WHERE project_name = @project)" : ""}
         ORDER BY persona_id`,
      )
      .pluck()
      .all(project ? { project } : {}) as string[];
  } catch (err) {
    throw fileError(dbPath, err);
  } finally {
    db.close();
  }
}

export function diffRuns(
  reportsDir: string,
  runIdA: string,
  runIdB: string,
): RunDiff | null {
  const dbPath = path.join(reportsDir, "history.db");
  if (!fs.existsSync(dbPath)) return null;

  const db = openDb(dbPath);
  try {
    const entries = loadHistory(reportsDir, { limit: 9999 });
    const runA = entries.find((e) => e.id === runIdA);
    const runB = entries.find((e) => e.id === runIdB);
    if (!runA || !runB) return null;

    // Dimension deltas
    const allDimensions = new Set([
      ...Object.keys(runA.dimensionAverages),
      ...Object.keys(runB.dimensionAverages),
    ]);
    const dimensionDeltas: Record<string, number> = {};
    for (const dim of allDimensions) {
      const a = runA.dimensionAverages[dim] ?? 0;
      const b = runB.dimensionAverages[dim] ?? 0;
      dimensionDeltas[dim] = Math.round((b - a) * 10) / 10;
    }

    // Issue diff
    const issuesA = db
      .prepare(
        `SELECT severity, description FROM issues_history WHERE run_id = ?`,
      )
      .all(runIdA) as Array<{ severity: string; description: string }>;
    const issuesB = db
      .prepare(
        `SELECT severity, description FROM issues_history WHERE run_id = ?`,
      )
      .all(runIdB) as Array<{ severity: string; description: string }>;

    const issueSetA = new Set(issuesA.map((i) => i.description));
    const issueSetB = new Set(issuesB.map((i) => i.description));

    const newIssues = issuesB.filter((i) => !issueSetA.has(i.description));
    const resolvedIssues = issuesA.filter(
      (i) => !issueSetB.has(i.description),
    );

    return {
      runA,
      runB,
      scoreDelta:
        isRunScored(runA) && isRunScored(runB)
          ? Math.round((runB.overallScore - runA.overallScore) * 10) / 10
          : 0,
      costDelta:
        Math.round((runB.totalCostUsd - runA.totalCostUsd) * 1000) / 1000,
      durationDelta: runB.durationMs - runA.durationMs,
      issuesDelta: runB.totalIssues - runA.totalIssues,
      dimensionDeltas,
      newIssues,
      resolvedIssues,
    };
  } catch (err) {
    throw fileError(dbPath, err);
  } finally {
    db.close();
  }
}
