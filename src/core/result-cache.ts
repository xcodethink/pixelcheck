/**
 * Result cache — local persistent cache for primitive results.
 *
 * Why: AI agents repeatedly hit the same URL with the same options
 * during reasoning loops. Without a cache every reasoning step burns
 * fresh vision tokens. This module memoises results from the
 * deterministic primitives (`judge`, `extract`, `see` w/ goal) so a
 * second identical call returns instantly, costs $0, and makes
 * `compare`'s double-blind mode amortise its judge calls across
 * comparisons.
 *
 * What is cacheable:
 *   - judge(url, rubrics, criteria, persona, model, ...)
 *   - extract(url, schema, instruction, selector, persona)
 *   - see(url, goal, persona, ...) — only when a goal triggered a
 *     vision call (no goal = no LLM cost = nothing to save)
 *
 * What is NOT cached:
 *   - act       — semantically wrong: NL `act { instruction }` and the
 *                 deterministic mutators are imperative state changes.
 *                 Re-running may produce different downstream state.
 *   - compare   — transparently benefits from judge cache (its two
 *                 per-side judge calls hit cache; synthesis is tiny).
 *   - audit_url — heavyweight, many-variable; deferred to a future task.
 *
 * Storage: SQLite at `~/.pixelcheck/result-cache.db` (override
 * via `AUDIT_RESULT_CACHE_PATH`). One table; one row per cache entry.
 * WAL transition is wrapped in a file-lock per the follow-up
 * pattern (see history.ts / agent/memory.ts).
 *
 * Key derivation: sha256 of canonical-JSON({ primitive, ...inputs }).
 * Each primitive defines what goes into `inputs`. Order independence
 * is achieved by sorting object keys recursively before stringify.
 *
 * TTL: default 24h, override via `AUDIT_RESULT_CACHE_TTL_MS`. Entries
 * older than the TTL are treated as misses and pruned opportunistically
 * when the DB is opened. Each row also records the version it was
 * written under — the result contract plus the package release, see
 * {@link cacheEntryVersion} — and a row from any other version is a miss
 * and is pruned. Tying rows to the release, not only to the contract,
 * means a release that fixes how a result is computed never serves a
 * value the previous release cached.
 *
 * Bypass:
 *   - `AUDIT_RESULT_CACHE_DISABLED=1` — global off-switch (no read, no write)
 *   - per-call `cache: false` — same effect but only for one call
 *   - per-call `cacheBust: true` — skip read but DO write the new result
 *
 * Concurrency: `INSERT ... ON CONFLICT(key) DO UPDATE` is one
 * statement; SQLite serialises it. Readers and writers across processes
 * share the WAL log.
 *
 * Cost-guard interaction: a cache HIT does not call any LLM and does
 * not touch the cost-guard. The returned result has `cost_usd = 0` and
 * `cache.cost_saved_usd` set to the original computation cost so
 * downstream callers can report savings.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import type Database from "better-sqlite3";

import { openManagedDatabase, type Migration } from "./db-migrate.js";
import { pixelcheckHome } from "./home-dir.js";
import { getLogger } from "./logger.js";
import { isCallCancelled } from "./call-scope.js";
import { RESULT_SCHEMA_VERSION, type ResultCacheMeta } from "./result-schema.js";
import { getPackageVersion } from "./version.js";
import { classifyHost } from "./url-guard.js";

const log = getLogger("result-cache");

export type { ResultCacheMeta };

/**
 * The version a cache row is stamped with and must match to be served:
 * `<result contract version>+pixelcheck.<package version>`, e.g.
 * `2.0.0+pixelcheck.3.0.0` (SemVer build-metadata form). It lives in the
 * existing `schema_version` column, so rows written before this format —
 * a bare contract version such as `1.4.0` — simply never match.
 *
 * The contract version alone is not enough: a release can change how a
 * value is computed without changing its shape, and a row cached by the
 * release before it would then be served for up to a full TTL.
 */
export function cacheEntryVersion(): string {
  return `${RESULT_SCHEMA_VERSION}+pixelcheck.${getPackageVersion()}`;
}

export interface ResultCacheConfig {
  /** Override the SQLite path. Defaults to env or `~/.pixelcheck/result-cache.db`. */
  dbPath?: string;
  /** Override the TTL. Defaults to env or 24h. */
  ttlMs?: number;
  /** Force-disable the cache for this instance. Defaults to env. */
  disabled?: boolean;
}

export interface ResultCacheLookupArgs {
  /** Logical primitive name. Must match what was stored. */
  primitive: string;
  /** Canonical-stringified input the cache key was derived from. */
  cacheKeyInputs: unknown;
}

export interface ResultCacheLookupHit<T> {
  hit: true;
  /** The cached value, with `cache` annotated for the consumer. */
  value: T;
  ageMs: number;
  key: string;
}

export interface ResultCacheLookupMiss {
  hit: false;
  key: string;
}

export type ResultCacheLookup<T> = ResultCacheLookupHit<T> | ResultCacheLookupMiss;

export interface WithResultCacheArgs<T> {
  primitive: string;
  /** What goes into the hash. Test seams MUST be excluded. */
  cacheKeyInputs: unknown;
  /**
   * The expensive computation. Receives the resolved cache key so the
   * result can embed its own `cache` field with the same key the cache
   * stored it under.
   */
  compute: (key: string) => Promise<T>;
  /**
   * Per-call disable. `false` = no read + no write. Defaults to true
   * (cache enabled — subject to env / config disable).
   */
  cacheEnabled?: boolean;
  /**
   * Per-call bust. `true` = skip read, still write. Default false.
   */
  cacheBust?: boolean;
  /** TTL override for this call. */
  ttlMs?: number;
  /**
   * Extracts the `cost_usd` from the freshly computed result so the
   * cache hit downstream can report `cost_saved_usd`. Defaults to
   * reading `result.cost_usd`.
   */
  costExtractor?: (result: T) => number;
  /**
   * Sets `result.cache` and `result.cost_usd` for the returned object.
   * Defaults to a shallow object spread; primitives with read-only
   * fields can supply a custom mutator.
   */
  applyCacheMeta?: (result: T, meta: ResultCacheMeta, hit: boolean) => T;
}

// ─────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PRUNE_INTERVAL_MS = 60 * 60 * 1000; // prune once per opened DB per hour
const DEFAULT_MAX_ROWS = 10000;
const DEFAULT_MAX_DISK_MB = 500;

export function defaultDbPath(): string {
  const env = process.env.AUDIT_RESULT_CACHE_PATH;
  if (env && env.length > 0) return env;
  return path.join(pixelcheckHome(), "result-cache.db");
}

function readEnvNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function isDisabledByEnv(): boolean {
  const v = (process.env.AUDIT_RESULT_CACHE_DISABLED ?? "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/**
 * Whether a page address is on this machine or a private network:
 * `localhost`, a loopback, private or link-local address. Such a page is
 * usually a development server whose content changes between calls, and
 * the same address (`localhost:3000`) serves different projects, while a
 * cache key knows only the address. Results for these pages are not
 * cached unless a call asks for it with `cache: true`.
 */
export function isLocalPageUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  try {
    return classifyHost(new URL(url).hostname) !== null;
  } catch {
    return false;
  }
}

/**
 * Whether a call's result may be cached: what the call asked for, and
 * when it did not say, every page except a local one (see
 * {@link isLocalPageUrl}).
 */
export function cacheEnabledFor(cache: boolean | undefined, url: unknown): boolean {
  return cache ?? !isLocalPageUrl(url);
}

// ─────────────────────────────────────────────────────────────
// Canonical JSON + key derivation
// ─────────────────────────────────────────────────────────────

/**
 * Sort object keys recursively before JSON.stringify so semantically
 * equivalent inputs produce the same string. Arrays preserve order
 * (order is meaningful for `steps`, `rubrics`, etc.). Functions and
 * undefined are dropped — same as default JSON.stringify behaviour.
 */
export function canonicalJsonStringify(value: unknown): string {
  const DROP = Symbol("drop");
  const seen = new WeakSet();
  const walk = (v: unknown): unknown => {
    if (v === null) return null;
    if (typeof v === "undefined" || typeof v === "function") return DROP;
    if (typeof v !== "object") {
      if (typeof v === "number" && !Number.isFinite(v)) return null;
      return v;
    }
    if (seen.has(v as object)) return null;
    seen.add(v as object);
    if (Array.isArray(v)) {
      // Arrays preserve length: undefined / functions become null
      // (matches default JSON.stringify behaviour).
      return v.map((item) => {
        const w = walk(item);
        return w === DROP ? null : w;
      });
    }
    const out: Record<string, unknown> = {};
    const keys = Object.keys(v as Record<string, unknown>).sort();
    for (const k of keys) {
      const next = walk((v as Record<string, unknown>)[k]);
      if (next === DROP) continue;
      out[k] = next;
    }
    return out;
  };
  const walked = walk(value);
  // Top-level undefined / function → emit "null" (JSON has no undefined).
  return JSON.stringify(walked === DROP ? null : walked);
}

/**
 * Compute the cache key for `(primitive, inputs)`. Stable across
 * processes, machines, and Node versions (sha256 + canonical JSON).
 */
export function cacheKeyFor(primitive: string, inputs: unknown): string {
  const canonical = canonicalJsonStringify({ primitive, inputs });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

// ─────────────────────────────────────────────────────────────
// SQLite layer
// ─────────────────────────────────────────────────────────────

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: "initial schema (result_cache)",
    up: `
      CREATE TABLE IF NOT EXISTS result_cache (
        key            TEXT PRIMARY KEY,
        primitive      TEXT NOT NULL,
        value_json     TEXT NOT NULL,
        schema_version TEXT NOT NULL,
        created_at     INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cache_created ON result_cache(created_at);
      CREATE INDEX IF NOT EXISTS idx_cache_primitive ON result_cache(primitive);
    `,
  },
  {
    version: 2,
    description:
      "add last_used_at for LRU disk-quota prune. Backfills with created_at.",
    up: `
      ALTER TABLE result_cache ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0;
      UPDATE result_cache SET last_used_at = created_at WHERE last_used_at = 0;
      CREATE INDEX IF NOT EXISTS idx_cache_last_used ON result_cache(last_used_at);
    `,
  },
];

interface DbHandle {
  db: Database.Database;
  /** When the last opportunistic prune ran. */
  lastPruneAt: number;
  /** The file it was opened on, to tell whether the path still names it. */
  fileId: string | null;
}

const dbHandles = new Map<string, DbHandle>();

/**
 * How long the cache waits for a lock another process holds: the lock
 * around its first switch to WAL, and SQLite's busy wait. Both waits block
 * the whole process, so every call it serves would stall with them; the
 * cache only saves time and money, so a call that finds it locked for
 * longer runs without it.
 */
export const CACHE_LOCK_WAIT_MS = 250;

function openDb(dbPath: string): Database.Database {
  return openManagedDatabase({
    dbPath,
    migrations: MIGRATIONS,
    busyTimeoutMs: CACHE_LOCK_WAIT_MS,
    lockTimeoutMs: CACHE_LOCK_WAIT_MS,
  });
}

/** Device and inode of the file at `filePath`, or null when there is none. */
function fileIdOf(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether `err` (or what caused it) says the file is not a usable SQLite
 * database: not one at all, or one whose contents are damaged.
 */
function isCorruptDatabaseError(err: unknown): boolean {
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
 * Move a damaged cache file, with its `-wal` and `-shm` files, to
 * `<file>.corrupt-<time>` so a new one can be started, when the path still
 * names the file found damaged (`fileId`; another process may have moved it
 * aside and started a new one already). Returns whether the path is free
 * for a new file.
 */
function setAsideCorruptFile(dbPath: string, fileId: string | null, err: unknown): boolean {
  if (fileId !== null && fileIdOf(dbPath) !== fileId) return true;
  const aside = `${dbPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  try {
    fs.renameSync(dbPath, aside);
  } catch (renameErr) {
    log.warn(
      { filePath: dbPath, err: errorText(err), renameErr: errorText(renameErr) },
      "result-cache: the cache file is not a readable database and could not be moved aside; running without the cache. Delete it to start a new one",
    );
    return false;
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
    "result-cache: the cache file is not a readable database; moved it aside and started a new one",
  );
  return true;
}

/**
 * The open cache at `dbPath`, or null when it cannot be opened: the call
 * then runs without the cache, and a warning names the file. A file that is
 * not a readable database is moved aside and a new one started.
 */
function getDb(dbPath: string): DbHandle | null {
  const open = dbHandles.get(dbPath);
  if (open) return open;
  for (let attempt = 0; attempt < 2; attempt++) {
    const fileId = fileIdOf(dbPath);
    try {
      const handle: DbHandle = { db: openDb(dbPath), lastPruneAt: 0, fileId: fileIdOf(dbPath) };
      dbHandles.set(dbPath, handle);
      return handle;
    } catch (err) {
      if (attempt === 0 && isCorruptDatabaseError(err) && setAsideCorruptFile(dbPath, fileId, err)) {
        continue;
      }
      log.warn(
        { filePath: dbPath, err: errorText(err) },
        "result-cache: could not open the cache file; running without the cache",
      );
      return null;
    }
  }
  return null;
}

/**
 * Note a cache read or write that failed, naming the file. When the file
 * turned out to be damaged, it is closed and moved aside, so the next call
 * starts a new one.
 */
function cacheOperationFailed(dbPath: string, handle: DbHandle, what: string, err: unknown): void {
  if (!isCorruptDatabaseError(err)) {
    log.warn({ filePath: dbPath, err: errorText(err) }, `result-cache: ${what} failed; continuing without the cache`);
    return;
  }
  if (dbHandles.get(dbPath) === handle) dbHandles.delete(dbPath);
  try {
    handle.db.close();
  } catch {
    // already closed
  }
  setAsideCorruptFile(dbPath, handle.fileId, err);
}

function shouldPrune(handle: DbHandle, now: number): boolean {
  return now - handle.lastPruneAt > PRUNE_INTERVAL_MS;
}

/**
 * Drop entries older than `maxAgeMs` and entries written under a
 * stricter schema version mismatch. Cheap; runs opportunistically when
 * the DB is opened (or via {@link pruneCache}).
 *
 * Also enforces the disk-quota caps:
 *   - AUDIT_RESULT_CACHE_MAX_ROWS  (default 10000)
 *   - AUDIT_RESULT_CACHE_MAX_DISK_MB (default 500)
 *
 * When either cap is exceeded, the oldest `last_used_at` rows are
 * deleted (LRU eviction) until the cap is satisfied. Eviction is
 * additive to TTL prune — TTL runs first, then LRU on the remainder.
 */
export function pruneCache(opts: {
  dbPath?: string;
  maxAgeMs?: number;
  now?: number;
  maxRows?: number;
  maxDiskMb?: number;
} = {}): { removed: number; lruEvicted: number } {
  const dbPath = opts.dbPath ?? defaultDbPath();
  const handle = getDb(dbPath);
  if (!handle) throw new Error(`The result cache at ${dbPath} could not be opened; see the warning logged before this.`);
  const now = opts.now ?? Date.now();
  const maxAge = opts.maxAgeMs ?? readEnvNumber("AUDIT_RESULT_CACHE_TTL_MS", DEFAULT_TTL_MS);
  const cutoff = now - maxAge;

  const stmt = handle.db.prepare(
    `DELETE FROM result_cache WHERE created_at < ? OR schema_version != ?`,
  );
  const info = stmt.run(cutoff, cacheEntryVersion());
  handle.lastPruneAt = now;
  const removed = Number(info.changes ?? 0);

  const maxRows =
    opts.maxRows ?? readEnvNumber("AUDIT_RESULT_CACHE_MAX_ROWS", DEFAULT_MAX_ROWS);
  const maxDiskMb =
    opts.maxDiskMb ??
    readEnvNumber("AUDIT_RESULT_CACHE_MAX_DISK_MB", DEFAULT_MAX_DISK_MB);
  const lruEvicted = enforceLruCaps({
    db: handle.db,
    dbPath,
    maxRows,
    maxDiskMb,
  });

  return { removed, lruEvicted };
}

/**
 * Evict oldest-`last_used_at` rows until both row-count and disk-MB
 * caps are satisfied. Setting either cap to 0 disables that cap.
 * Returns total rows evicted.
 */
function enforceLruCaps(args: {
  db: Database.Database;
  dbPath: string;
  maxRows: number;
  maxDiskMb: number;
}): number {
  let evicted = 0;
  const { db, dbPath, maxRows, maxDiskMb } = args;

  // Row-count cap
  if (maxRows > 0) {
    const row = db.prepare(`SELECT COUNT(*) as n FROM result_cache`).get() as
      | { n: number }
      | undefined;
    const total = Number(row?.n ?? 0);
    if (total > maxRows) {
      const overshoot = total - maxRows;
      const info = db
        .prepare(
          `DELETE FROM result_cache WHERE key IN (
             SELECT key FROM result_cache ORDER BY last_used_at ASC LIMIT ?
           )`,
        )
        .run(overshoot);
      evicted += Number(info.changes ?? 0);
    }
  }

  // Disk-MB cap — fs.statSync of the DB file is cheap and matches what
  // a user `du -h` would report. We don't VACUUM here; freed pages are
  // reused on the next write. If the user wants tight reclamation,
  // they can run `sqlite3 result-cache.db "VACUUM"` manually.
  if (maxDiskMb > 0) {
    const cap = maxDiskMb * 1024 * 1024;
    let size: number;
    try {
      size = fs.statSync(dbPath).size;
    } catch {
      // Brand-new DB or fs error — skip
      return evicted;
    }
    // Iteratively delete a percentage of remaining rows until under cap
    // (or table is empty). Capped at 6 iterations to bound worst-case.
    const startSize = size;
    for (let i = 0; i < 6 && size > cap; i++) {
      const row = db
        .prepare(`SELECT COUNT(*) as n FROM result_cache`)
        .get() as { n: number } | undefined;
      const total = Number(row?.n ?? 0);
      if (total === 0) break;
      // Aim to free ~10% per round of the overshoot ratio
      const overshoot = size - cap;
      const fractionToEvict = Math.min(0.5, overshoot / Math.max(size, 1));
      const targetEvict = Math.max(1, Math.ceil(total * fractionToEvict));
      const info = db
        .prepare(
          `DELETE FROM result_cache WHERE key IN (
             SELECT key FROM result_cache ORDER BY last_used_at ASC LIMIT ?
           )`,
        )
        .run(targetEvict);
      const justEvicted = Number(info.changes ?? 0);
      if (justEvicted === 0) break;
      evicted += justEvicted;
      try {
        size = fs.statSync(dbPath).size;
      } catch {
        break;
      }
      // Diminishing returns: if size barely changed (< 1% of start),
      // SQLite isn't releasing pages — stop and let next prune retry.
      if (i > 0 && Math.abs(size - startSize) < startSize * 0.01) break;
    }
  }

  return evicted;
}

// ─────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────

export interface ResultCacheRow {
  primitive: string;
  value: unknown;
  schemaVersion: string;
  createdAt: number;
}

/**
 * Look up a cache entry. Returns null if disabled, missing, expired,
 * or written under an incompatible schema version.
 */
export function lookupCache<T = unknown>(args: {
  key: string;
  ttlMs?: number;
  now?: number;
  config?: ResultCacheConfig;
}): { hit: false } | { hit: true; value: T; ageMs: number } {
  const cfg = args.config ?? {};
  const disabled = cfg.disabled ?? isDisabledByEnv();
  if (disabled) return { hit: false };

  const dbPath = cfg.dbPath ?? defaultDbPath();
  const handle = getDb(dbPath);
  if (!handle) return { hit: false };
  const now = args.now ?? Date.now();

  if (shouldPrune(handle, now)) {
    try {
      pruneCache({ dbPath, maxAgeMs: cfg.ttlMs, now });
    } catch (err) {
      cacheOperationFailed(dbPath, handle, "prune", err);
      if (dbHandles.get(dbPath) !== handle) return { hit: false };
    }
  }

  let row: { value_json: string; schema_version: string; created_at: number } | undefined;
  try {
    row = handle.db
      .prepare(
        `SELECT value_json, schema_version, created_at FROM result_cache WHERE key = ?`,
      )
      .get(args.key) as
      | { value_json: string; schema_version: string; created_at: number }
      | undefined;
  } catch (err) {
    cacheOperationFailed(dbPath, handle, "lookup", err);
    return { hit: false };
  }

  if (!row) return { hit: false };

  if (row.schema_version !== cacheEntryVersion()) {
    // Written by another release or under another contract — treat as a
    // miss; it'll be re-written and the next prune will sweep stragglers.
    return { hit: false };
  }

  const ttl = args.ttlMs ?? cfg.ttlMs ?? readEnvNumber("AUDIT_RESULT_CACHE_TTL_MS", DEFAULT_TTL_MS);
  const ageMs = now - row.created_at;
  if (ageMs > ttl) return { hit: false };

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value_json);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "result-cache: stored JSON unparsable; ignoring entry",
    );
    return { hit: false };
  }

  // Bump last_used_at for LRU eviction. Best-effort — never fail
  // a hit on a write failure (the row data we already have is still
  // valid even if the touch fails).
  try {
    handle.db
      .prepare(`UPDATE result_cache SET last_used_at = ? WHERE key = ?`)
      .run(now, args.key);
  } catch (err) {
    cacheOperationFailed(dbPath, handle, "last_used_at touch", err);
  }

  return { hit: true, value: parsed as T, ageMs };
}

/**
 * Persist a result. Atomic upsert via `INSERT ... ON CONFLICT DO UPDATE`
 * so two writers racing the same key converge cleanly.
 */
export function storeCache(args: {
  key: string;
  primitive: string;
  value: unknown;
  now?: number;
  config?: ResultCacheConfig;
}): void {
  const cfg = args.config ?? {};
  const disabled = cfg.disabled ?? isDisabledByEnv();
  if (disabled) return;

  const dbPath = cfg.dbPath ?? defaultDbPath();
  const handle = getDb(dbPath);
  if (!handle) return;
  const now = args.now ?? Date.now();

  let json: string;
  try {
    json = JSON.stringify(args.value);
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err), primitive: args.primitive },
      "result-cache: serialisation failed; skipping write",
    );
    return;
  }

  try {
    handle.db
      .prepare(
        `INSERT INTO result_cache (key, primitive, value_json, schema_version, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           primitive = excluded.primitive,
           value_json = excluded.value_json,
           schema_version = excluded.schema_version,
           created_at = excluded.created_at,
           last_used_at = excluded.last_used_at`,
      )
      .run(args.key, args.primitive, json, cacheEntryVersion(), now, now);
  } catch (err) {
    cacheOperationFailed(dbPath, handle, `write (${args.primitive})`, err);
  }
}

function defaultCostExtractor(result: unknown): number {
  if (
    result &&
    typeof result === "object" &&
    "cost_usd" in result &&
    typeof (result as { cost_usd: unknown }).cost_usd === "number"
  ) {
    return (result as { cost_usd: number }).cost_usd;
  }
  return 0;
}

function defaultApplyCacheMeta<T>(result: T, meta: ResultCacheMeta, hit: boolean): T {
  if (!result || typeof result !== "object") return result;
  const obj = result as Record<string, unknown>;
  if (hit) {
    // Zero out cost_usd so callers aggregating cost (e.g. compare summing
    // its two judge calls) do not double-count cached work.
    return { ...obj, cost_usd: 0, cache: meta } as T;
  }
  return { ...obj, cache: meta } as T;
}

/**
 * Wrap a primitive's expensive computation with the result cache.
 *
 * On hit: returns the cached value with `cache.hit=true`,
 *   `cache.cost_saved_usd` = the original cost, and the result's own
 *   `cost_usd` zeroed.
 *
 * On miss: computes via `compute(key)` and persists the result before
 *   returning it with `cache.hit=false`. A result is not persisted when it
 *   failed (see `isCacheableResult`) or when its tool call was cancelled
 *   while it was computed: a cancelled call can stop part-way through and
 *   still return something that looks complete.
 *
 * Disabled: bypass entirely; computes and returns without touching the
 *   DB. The result still has `cache: undefined` so the schema sees a
 *   uniform shape.
 */
export async function withResultCache<T>(args: WithResultCacheArgs<T>): Promise<T> {
  const enabled = args.cacheEnabled ?? true;
  const key = cacheKeyFor(args.primitive, args.cacheKeyInputs);
  const apply = args.applyCacheMeta ?? defaultApplyCacheMeta;
  const extractCost = args.costExtractor ?? defaultCostExtractor;

  if (!enabled || isDisabledByEnv()) {
    const fresh = await args.compute(key);
    return fresh;
  }

  if (!args.cacheBust) {
    const lookup = lookupCache<T>({ key, ttlMs: args.ttlMs });
    // A failed result never counts as a hit, including one an older
    // version stored before failures stopped being cached.
    if (lookup.hit && isCacheableResult(lookup.value)) {
      const cost = extractCost(lookup.value);
      const meta: ResultCacheMeta = {
        hit: true,
        age_ms: lookup.ageMs,
        key,
        cost_saved_usd: cost,
      };
      return apply(lookup.value, meta, true);
    }
  }

  const fresh = await args.compute(key);
  if (isCacheableResult(fresh) && !isCallCancelled()) {
    storeCache({ key, primitive: args.primitive, value: fresh });
  }
  const meta: ResultCacheMeta = { hit: false, age_ms: 0, key };
  return apply(fresh, meta, false);
}

/**
 * Only results that worked are cached: those with no `status` field or
 * with `status: "ok"`. A failure (no API key, a rejected key, a page that
 * did not open) is specific to the moment it happened. Caching it would
 * replay the same failure for the whole TTL after the cause was fixed.
 */
export function isCacheableResult(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
  if (!("status" in value)) return true;
  return (value as { status?: unknown }).status === "ok";
}

// ─────────────────────────────────────────────────────────────
// Test seams
// ─────────────────────────────────────────────────────────────

/** Test-only: close & forget every cached DB handle (forces re-open). */
export function _resetCacheForTests(): void {
  for (const h of dbHandles.values()) {
    try {
      h.db.close();
    } catch {
      // ignore
    }
  }
  dbHandles.clear();
}

/** Test-only: peek at how many handles are currently open. */
export function _openHandleCountForTests(): number {
  return dbHandles.size;
}
