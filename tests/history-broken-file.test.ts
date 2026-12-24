/**
 * A history.db that cannot be used.
 *
 * Saving a run is optional for the audit that saves it: a file that is not
 * a readable database, or is damaged, is moved aside
 * (`history.db.corrupt-<time>`) and the run saved to a new one; a file a
 * newer version wrote is left as it is, and the error names it. The HTML
 * report leaves its trend chart out instead of failing. Reading the history
 * (`history`, `trends`, `diff`, `get_last_report`) fails with an error that
 * names the file and says what to do, and leaves the file where it is.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

import {
  HistoryFileError,
  diffRuns,
  listHistoryProjects,
  loadHistory,
  saveAuditToHistory,
} from "../src/core/history.js";
import { writeHtmlReport } from "../src/core/reporter.js";
import { getLogger } from "../src/core/logger.js";
import type { AuditRun, ProjectConfig } from "../src/core/types.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_ENTRY = path.join(REPO_ROOT, "dist/cli.js");

function audit(runId = "2026-04-12_120000_test", issues = 1): AuditRun {
  const config: ProjectConfig = {
    project_name: "test-project",
    base_url: "https://example.com",
    default_concurrency: 1,
    default_timeout_ms: 30000,
    default_locale: "en",
    cost_mode: "balanced",
    models: {
      default: "m",
      critic: "m",
      computer_use: "m",
      planner: "m",
      navigator: "m",
      replan: "m",
      navigator_economy: "m",
    },
    budget_usd: 1,
    redact_patterns: [],
  };
  return {
    run_id: runId,
    project_name: "test-project",
    base_url: "https://example.com",
    started_at: "2026-04-12T12:00:00Z",
    finished_at: "2026-04-12T12:01:00Z",
    duration_ms: 60000,
    results: [
      {
        scenario_id: "smoke",
        scenario_name: "Smoke",
        persona_id: "us-free",
        persona_display_name: "US Free",
        started_at: "2026-04-12T12:00:00Z",
        finished_at: "2026-04-12T12:01:00Z",
        duration_ms: 60000,
        status: "pass",
        fingerprint_id: "f",
        steps: [],
        scores: [{ dimension: "completion", score: 8, justification: "ok" }],
        overall_score: 8,
        issues: Array.from({ length: issues }, (_, i) => ({
          severity: "medium" as const,
          description: `Issue ${i} ${"x".repeat(issues > 1 ? 500 : 0)}`,
          recommendation: "Fix it",
        })),
        artifacts: {},
        cost_usd: 0.01,
      },
    ],
    summary: {
      planned: 1,
      total: 1,
      pass: 1,
      pass_with_issues: 0,
      fail: 0,
      total_cost_usd: 0.01,
      total_issues: issues,
      critical_issues: 0,
    },
    config,
  };
}

let dir: string;
let dbPath: string;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "history-broken-"));
  dbPath = path.join(dir, "history.db");
  warn = vi.spyOn(getLogger("history"), "warn");
});

afterEach(() => {
  warn.mockRestore();
  fs.rmSync(dir, { recursive: true, force: true });
});

function asideFiles(): string[] {
  return fs.readdirSync(dir).filter((f) => /^history\.db\.corrupt-/.test(f));
}

function writeNotADatabase(): void {
  fs.writeFileSync(dbPath, "This is not a SQLite database. ".repeat(20));
}

function writeNewerVersion(): void {
  const db = new Database(dbPath);
  db.pragma("user_version = 99");
  db.close();
}

/** A real history whose pages past the first are overwritten. */
function writeDamaged(): void {
  saveAuditToHistory(audit("2026-04-11_120000_seed", 300), dir);
  const db = new Database(dbPath);
  db.pragma("wal_checkpoint(TRUNCATE)");
  db.close();
  const fd = fs.openSync(dbPath, "r+");
  const size = fs.fstatSync(fd).size;
  expect(size).toBeGreaterThan(8192);
  const junk = Buffer.alloc(size - 4096, 0xa5);
  fs.writeSync(fd, junk, 0, junk.length, 4096);
  fs.closeSync(fd);
}

/** The error `fn` throws. */
function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error("expected an error");
}

describe("saving a run", () => {
  it("moves a file that is not a database aside and saves the run to a new one", () => {
    writeNotADatabase();
    expect(() => saveAuditToHistory(audit(), dir)).not.toThrow();
    const aside = asideFiles();
    expect(aside).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, aside[0]!), "utf-8")).toContain("This is not a SQLite database.");
    expect(warn.mock.calls.map((c: unknown[]) => c[0])).toContainEqual(
      expect.objectContaining({ filePath: dbPath, movedTo: path.join(dir, aside[0]!) }),
    );
    expect(loadHistory(dir).map((e) => e.id)).toEqual(["2026-04-12_120000_test"]);
  });

  it("moves a damaged file aside and saves the run to a new one", () => {
    writeDamaged();
    expect(() => saveAuditToHistory(audit(), dir)).not.toThrow();
    expect(asideFiles()).toHaveLength(1);
    expect(warn.mock.calls.map((c: unknown[]) => (c[0] as { filePath?: string }).filePath)).toContain(dbPath);
    expect(loadHistory(dir).map((e) => e.id)).toEqual(["2026-04-12_120000_test"]);
  });

  it("leaves a file a newer version wrote, and the error names it", () => {
    writeNewerVersion();
    const err = thrown(() => saveAuditToHistory(audit(), dir));
    expect(err).toBeInstanceOf(HistoryFileError);
    expect((err as Error).message).toContain(dbPath);
    expect((err as Error).message).toContain("newer version");
    expect(asideFiles()).toHaveLength(0);
    const after = new Database(dbPath, { readonly: true });
    expect(after.pragma("user_version", { simple: true })).toBe(99);
    after.close();
  });
});

describe("reading the history", () => {
  for (const [name, write, says] of [
    ["not a database", writeNotADatabase, "Move it aside or delete it"],
    ["damaged", writeDamaged, "Move it aside or delete it"],
    ["written by a newer version", writeNewerVersion, "newer version"],
  ] as const) {
    it(`a file that is ${name}: names the file and says what to do, and leaves it`, () => {
      write();
      for (const read of [
        () => loadHistory(dir),
        () => listHistoryProjects(dir),
        () => diffRuns(dir, "a", "b"),
      ]) {
        const err = thrown(read);
        expect(err).toBeInstanceOf(HistoryFileError);
        expect((err as Error).message).toContain(dbPath);
        expect((err as Error).message).toContain(says);
      }
      expect(asideFiles()).toHaveLength(0);
    });
  }

  it("says what to do before the file's path, which an MCP error reply may cut", () => {
    const longDir = path.join(dir, "a-folder-with-a-long-name-".repeat(6));
    fs.mkdirSync(longDir);
    fs.writeFileSync(path.join(longDir, "history.db"), "This is not a SQLite database. ".repeat(20));
    const err = thrown(() => loadHistory(longDir));
    expect(err).toBeInstanceOf(HistoryFileError);
    expect((err as Error).message.slice(0, 200)).toContain("Move it aside or delete it");
    expect((err as Error).message).toContain(path.join(longDir, "history.db"));
  });

  it("the HTML report leaves the trend chart out and names the file", () => {
    writeNewerVersion();
    const reporterWarn = vi.spyOn(getLogger("reporter"), "warn");
    try {
      const runDir = path.join(dir, "run");
      fs.mkdirSync(runDir);
      const out = writeHtmlReport(audit(), runDir, dir);
      expect(fs.existsSync(out)).toBe(true);
      expect(reporterWarn.mock.calls.map((c: unknown[]) => (c[0] as { filePath?: string }).filePath)).toContain(dbPath);
    } finally {
      reporterWarn.mockRestore();
    }
  });
});

describe("pixelcheck history", () => {
  beforeAll(() => {
    if (!fs.existsSync(CLI_ENTRY)) throw new Error(`Missing ${CLI_ENTRY}. Run \`npm run build\` before this test.`);
  });

  it("ends with the file and what to do, not a stack trace", () => {
    writeNotADatabase();
    const env = { ...process.env, PIXELCHECK_HOME: path.join(dir, "home"), AUDIT_COST_GUARD_DISABLED: "1" } as NodeJS.ProcessEnv;
    delete env.ANTHROPIC_API_KEY;
    const r = spawnSync(process.execPath, [CLI_ENTRY, "history", "-o", dir], { cwd: dir, env, encoding: "utf8", timeout: 60_000 });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(dbPath);
    expect(r.stderr).toContain("Move it aside or delete it");
    expect(r.stderr).not.toContain("SqliteError");
    expect(r.stderr).not.toMatch(/\n\s+at /);
  }, 30_000);
});
