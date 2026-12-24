/**
 * What to do with a SQLite file that cannot be used.
 *
 * The caches and stores PixelCheck keeps (the result cache, the plan cache,
 * agent memory) only save time and money, so a file that cannot be opened
 * or read must not fail the call or the audit they serve. A file SQLite
 * reports as not a database, or as damaged, is moved aside to
 * `<file>.corrupt-<time>` so a new one can be started. A file written by a
 * newer version is left as it is.
 */

import * as fs from "node:fs";
import type Database from "better-sqlite3";
import type { Logger } from "./logger.js";
import { openManagedDatabase, type Migration } from "./db-migrate.js";
import { FileLockTimeout } from "./file-lock.js";

/** Device and inode of the file at `filePath`, or null when there is none. */
export function fileIdOf(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether `err` (or what caused it) says the file is not a usable SQLite
 * database: not one at all, or one whose contents are damaged.
 */
export function isCorruptDatabaseError(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e !== undefined && e !== null && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    if (code === "SQLITE_NOTADB" || (typeof code === "string" && code.startsWith("SQLITE_CORRUPT"))) {
      return true;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether `err` (or what caused it) is a wait that ran out: another process
 * held the file, or the lock around its first switch to WAL. A later try
 * may succeed.
 */
export function isBusyDatabaseError(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e !== undefined && e !== null && depth < 5; depth++) {
    if (e instanceof FileLockTimeout) return true;
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"))) {
      return true;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

/** Put the file at `from` back at `to`, unless a file is there by now. */
function putBack(from: string, to: string): boolean {
  try {
    // A link fails when `to` exists, where a rename would replace it.
    fs.linkSync(from, to);
    fs.unlinkSync(from);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
  }
  try {
    // A file system without hard links.
    if (fs.existsSync(to)) return false;
    fs.renameSync(from, to);
    return true;
  } catch {
    return false;
  }
}

/**
 * Move a damaged database file, with its `-wal` and `-shm` files, to
 * `<file>.corrupt-<time>` so a new one can be started, when the path still
 * names the file found damaged (`fileId`; another process may have moved it
 * aside and started a new one already). A file that was not identified when
 * it failed is left where it is. Returns whether the path is free for a new
 * file. `label` starts the warnings logged, which name the file.
 */
export function setAsideCorruptFile(
  dbPath: string,
  fileId: string | null,
  err: unknown,
  log: Logger,
  label: string,
): boolean {
  if (fileId === null) {
    log.warn(
      { filePath: dbPath, err: errorText(err) },
      `${label}: the file is not a readable database, and was left where it is. Delete it to start a new one`,
    );
    return false;
  }
  if (fileIdOf(dbPath) !== fileId) return true;
  const aside = `${dbPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    fs.renameSync(dbPath, aside);
  } catch (renameErr) {
    log.warn(
      { filePath: dbPath, err: errorText(err), renameErr: errorText(renameErr) },
      `${label}: the file is not a readable database and could not be moved aside. Delete it to start a new one`,
    );
    return false;
  }
  if (fileIdOf(aside) !== fileId) {
    // Between the check and the rename, another process moved the damaged
    // file aside and started a new one, which was moved instead.
    if (!putBack(aside, dbPath)) {
      log.warn(
        { filePath: dbPath, movedTo: aside },
        `${label}: moved aside a file another process had just started, and could not put it back`,
      );
    }
    return true;
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      fs.renameSync(dbPath + suffix, aside + suffix);
    } catch {
      // Absent, most often. A leftover -shm is rebuilt; a -wal is not
      // replayed into a new file whose header does not match it.
    }
  }
  log.warn(
    { filePath: dbPath, movedTo: aside, err: errorText(err) },
    `${label}: the file is not a readable database; moved it aside and started a new one`,
  );
  return true;
}

/** Files already warned about in this process. */
const warnedFiles = new Set<string>();

/**
 * A SQLite store a caller can run without, opened on first use. When it
 * cannot be opened or read, one warning per process names the file, and
 * each method gets the answer it would get with the store turned off. A
 * file that is not a readable database, or is damaged, is closed and moved
 * aside, and a new one started; a file a newer version wrote is left as it
 * is. A file another process holds is tried again on the next use.
 */
export class OptionalDatabase {
  private db: Database.Database | null = null;
  /** The file `db` was opened on, to tell whether the path still names it. */
  private fileId: string | null = null;
  /** Set when the file cannot be used, not only busy: the store stays off. */
  private unusable = false;

  constructor(
    private readonly opts: {
      dbPath: string;
      migrations: Migration[];
      log: Logger;
      /** Starts each warning, e.g. "plan-cache". */
      label: string;
    },
  ) {}

  /**
   * `fn` run on the open database, or `fallback` when the database cannot
   * be opened or `fn` fails on it.
   */
  run<T>(what: string, fallback: T, fn: (db: Database.Database) => T): T {
    const db = this.open();
    if (!db) return fallback;
    try {
      return fn(db);
    } catch (err) {
      this.failed(what, err, db);
      return fallback;
    }
  }

  close(): void {
    if (!this.db) return;
    try {
      this.db.close();
    } catch {
      // already closed
    }
    this.db = null;
  }

  private open(): Database.Database | null {
    if (this.db) return this.db;
    if (this.unusable) return null;
    const { dbPath, migrations, log, label } = this.opts;
    for (let attempt = 0; attempt < 2; attempt++) {
      const fileId = fileIdOf(dbPath);
      try {
        this.db = openManagedDatabase({ dbPath, migrations });
        this.fileId = fileIdOf(dbPath);
        return this.db;
      } catch (err) {
        if (attempt === 0 && isCorruptDatabaseError(err) && setAsideCorruptFile(dbPath, fileId, err, log, label)) {
          continue;
        }
        if (isBusyDatabaseError(err)) {
          // Another process holds it: the next use tries again.
          this.warnOnce(err, `${label}: the file is in use by another process; running without it for now`);
          return null;
        }
        this.unusable = true;
        this.warnOnce(err, `${label}: could not open the file; running without it`);
        return null;
      }
    }
    return null;
  }

  private failed(what: string, err: unknown, db: Database.Database): void {
    if (!isCorruptDatabaseError(err)) {
      this.warnOnce(err, `${this.opts.label}: ${what} failed; running without it`);
      return;
    }
    if (this.db === db) this.close();
    if (!setAsideCorruptFile(this.opts.dbPath, this.fileId, err, this.opts.log, this.opts.label)) {
      this.unusable = true;
    }
  }

  private warnOnce(err: unknown, message: string): void {
    const { dbPath, log } = this.opts;
    if (warnedFiles.has(dbPath)) return;
    warnedFiles.add(dbPath);
    log.warn({ filePath: dbPath, err: errorText(err) }, message);
  }
}
