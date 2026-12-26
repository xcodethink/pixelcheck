/**
 * Unit tests for src/core/artifacts-prune.ts.
 *
 * Coverage:
 *   - Default retention is 30 days
 *   - Env override sets retention per kind (AUDIT_<KIND>_RETENTION_DAYS)
 *   - 0 means "infinite retention" (skip), not "delete everything"
 *   - Default dir is ~/.pixelcheck/<kind> unless AUDIT_<KIND>_DIR set
 *   - Missing dir → skipped (not an error)
 *   - Mtime older than cutoff → deleted; younger → kept
 *   - bytesFreed reflects the recursive size of deleted entries
 *   - File errors are captured into entry.errors, not thrown
 *   - pruneAllArtifacts writes the stamp file (mode 0600)
 *   - skipStamp option suppresses stamp write
 *   - pruneIfStale skips when stamp < 24h old, runs when > 24h or missing
 *   - renderPruneReport produces stable strings
 *   - formatBytes covers 0 / B / KB / MB / GB
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ARTIFACT_KINDS,
  defaultArtifactDir,
  retentionDaysFor,
  pruneOneKind,
  pruneAllArtifacts,
  pruneIfStale,
  renderPruneReport,
  formatBytes,
  type ArtifactKind,
} from "../src/core/artifacts-prune.js";

let tmpHome: string;
let savedEnv: NodeJS.ProcessEnv;

function makeTmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "prune-test-"));
}

/**
 * The directory name standing for `label`. Prune deletes only directories
 * named the way a primitive names a call (`<UTC time>-<6 hex>`), so each
 * label maps to one such name.
 */
const callNames = new Map<string, string>();
function callName(label: string): string {
  let name = callNames.get(label);
  if (name === undefined) {
    name = `2026-01-01T00-00-00-000Z-${(callNames.size + 1).toString(16).padStart(6, "0")}`;
    callNames.set(label, name);
  }
  return name;
}

/** A folder with one file under exactly this name, which is how the folders of audits and jobs are named. */
function makeAudit(dir: string, name: string, ageDays: number, bytes = 100): void {
  const from = makeEntry(dir, name, ageDays, bytes);
  fs.renameSync(from, path.join(dir, name));
}

function makeEntry(
  dir: string,
  name: string,
  ageDays: number,
  bytes = 100,
): string {
  const sub = path.join(dir, callName(name));
  fs.mkdirSync(sub, { recursive: true });
  const file = path.join(sub, "data.bin");
  fs.writeFileSync(file, Buffer.alloc(bytes));
  const ageMs = ageDays * 24 * 60 * 60 * 1000;
  const past = new Date(Date.now() - ageMs);
  fs.utimesSync(sub, past, past);
  fs.utimesSync(file, past, past);
  return sub;
}

function makeFile(dir: string, name: string, ageDays: number, bytes = 100): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, Buffer.alloc(bytes));
  const past = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, past, past);
}

beforeEach(() => {
  savedEnv = { ...process.env };
  tmpHome = makeTmpHome();
  // The shared setup's home would win over the older name set here.
  delete process.env.PIXELCHECK_HOME;
  process.env.AUDIT_HOME = tmpHome;
  for (const k of ARTIFACT_KINDS) {
    delete process.env[`AUDIT_${k.toUpperCase()}_DIR`];
    delete process.env[`AUDIT_${k.toUpperCase()}_RETENTION_DAYS`];
  }
  delete process.env.AUDIT_DIAGNOSE_DIR;
  delete process.env.AUDIT_DIAGNOSE_RETENTION_DAYS;
});

afterEach(() => {
  process.env = savedEnv;
  try {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  } catch {
    // best-effort
  }
});

describe("retention day resolution", () => {
  it("defaults to 30 days when env is unset", () => {
    for (const kind of ARTIFACT_KINDS) {
      expect(retentionDaysFor(kind)).toBe(30);
    }
  });

  it("honors AUDIT_<KIND>_RETENTION_DAYS env", () => {
    process.env.AUDIT_SEES_RETENTION_DAYS = "7";
    process.env.AUDIT_ACTS_RETENTION_DAYS = "0";
    expect(retentionDaysFor("sees")).toBe(7);
    expect(retentionDaysFor("acts")).toBe(0);
    expect(retentionDaysFor("judges")).toBe(30);
  });

  it("ignores garbage env values and falls back to default", () => {
    process.env.AUDIT_SEES_RETENTION_DAYS = "not-a-number";
    expect(retentionDaysFor("sees")).toBe(30);
    process.env.AUDIT_SEES_RETENTION_DAYS = "-5";
    expect(retentionDaysFor("sees")).toBe(30);
  });
});

describe("artifact dir resolution", () => {
  it("defaults to ~/.pixelcheck/<kind> with PIXELCHECK_HOME applied", () => {
    expect(defaultArtifactDir("sees")).toBe(path.join(tmpHome, "sees"));
    expect(defaultArtifactDir("compares")).toBe(
      path.join(tmpHome, "compares"),
    );
  });

  it("honors AUDIT_<KIND>_DIR override", () => {
    const custom = path.join(tmpHome, "custom-sees");
    process.env.AUDIT_SEES_DIR = custom;
    expect(defaultArtifactDir("sees")).toBe(custom);
  });

  it("prunes diagnose artifacts in diagnoses/, with diagnose's singular variable names", () => {
    expect(ARTIFACT_KINDS).toContain("diagnoses");
    expect(defaultArtifactDir("diagnoses")).toBe(path.join(tmpHome, "diagnoses"));
    const custom = path.join(tmpHome, "custom-diagnoses");
    process.env.AUDIT_DIAGNOSE_DIR = custom;
    process.env.AUDIT_DIAGNOSE_RETENTION_DAYS = "7";
    try {
      expect(defaultArtifactDir("diagnoses")).toBe(custom);
      expect(retentionDaysFor("diagnoses")).toBe(7);
      makeEntry(custom, "old", 10);
      makeEntry(custom, "new", 1);
      const entry = pruneOneKind("diagnoses");
      expect(entry.deleted).toBe(1);
      expect(fs.existsSync(path.join(custom, callName("new")))).toBe(true);
    } finally {
      delete process.env.AUDIT_DIAGNOSE_DIR;
      delete process.env.AUDIT_DIAGNOSE_RETENTION_DAYS;
    }
  });
});

describe("pruneOneKind", () => {
  it("returns skipped when dir is missing", () => {
    const entry = pruneOneKind("sees");
    expect(entry.skipped).toBe(true);
    expect(entry.scanned).toBe(0);
    expect(entry.deleted).toBe(0);
  });

  it("returns skipped when retention is 0 (infinite)", () => {
    process.env.AUDIT_SEES_RETENTION_DAYS = "0";
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    makeEntry(dir, "old-call", 90);
    const entry = pruneOneKind("sees");
    expect(entry.skipped).toBe(true);
    expect(fs.existsSync(path.join(dir, callName("old-call")))).toBe(true);
  });

  it("deletes entries older than retention, keeps newer ones", () => {
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    makeEntry(dir, "old-call", 60, 200); // 60d > 30d retention → delete
    makeEntry(dir, "fresh-call", 5, 200); // 5d < 30d → keep
    const entry = pruneOneKind("sees");
    expect(entry.skipped).toBe(false);
    expect(entry.scanned).toBe(2);
    expect(entry.deleted).toBe(1);
    expect(entry.bytesFreed).toBeGreaterThanOrEqual(200);
    expect(fs.existsSync(path.join(dir, callName("old-call")))).toBe(false);
    expect(fs.existsSync(path.join(dir, callName("fresh-call")))).toBe(true);
  });

  it("deletes nothing when all entries are within retention", () => {
    const dir = path.join(tmpHome, "judges");
    fs.mkdirSync(dir);
    makeEntry(dir, "a", 1);
    makeEntry(dir, "b", 10);
    const entry = pruneOneKind("judges");
    expect(entry.deleted).toBe(0);
    expect(entry.scanned).toBe(2);
  });

  it("respects custom retention via env", () => {
    process.env.AUDIT_SEES_RETENTION_DAYS = "3";
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    makeEntry(dir, "5-day-old", 5);
    makeEntry(dir, "1-day-old", 1);
    const entry = pruneOneKind("sees");
    expect(entry.deleted).toBe(1);
    expect(fs.existsSync(path.join(dir, callName("5-day-old")))).toBe(false);
    expect(fs.existsSync(path.join(dir, callName("1-day-old")))).toBe(true);
  });

  it("uses injected `now` for deterministic tests", () => {
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    const sub = makeEntry(dir, "x", 0, 50);
    // utimesSync above set mtime to ~now. Pretend "now" is 100 days
    // later → entry should be older than 30d retention.
    const future = new Date(Date.now() + 100 * 24 * 60 * 60 * 1000);
    const entry = pruneOneKind("sees", { now: () => future });
    expect(entry.deleted).toBe(1);
    expect(fs.existsSync(sub)).toBe(false);
  });
});

describe("pruneAllArtifacts", () => {
  it("walks all 9 kinds and aggregates totals", () => {
    for (const kind of ARTIFACT_KINDS) {
      const dir = path.join(tmpHome, kind);
      fs.mkdirSync(dir);
      if (kind === "judgements") makeFile(dir, "9f2c4a1be07d3355.json", 60, 100);
      else if (kind === "audits") makeAudit(dir, "9f2c4a1be07d3355", 60, 100);
      else if (kind === "jobs") makeAudit(dir, "j-9f2c4a1be07d", 60, 100);
      else makeEntry(dir, "old", 60, 100);
    }
    const result = pruneAllArtifacts({ skipStamp: true });
    expect(result.entries.length).toBe(9);
    expect(result.totalDeleted).toBe(9);
    expect(result.totalBytesFreed).toBeGreaterThanOrEqual(900);
  });

  it("deletes the old files of judgements, and nothing else in their folder", () => {
    const dir = path.join(tmpHome, "judgements");
    fs.mkdirSync(dir);
    const old = ["9f2c4a1be07d3355.json", "9f2c4a1be07d3355.answer.json", "9f2c4a1be07d3355.answer.json.4321-a1b2c3"];
    for (const name of old) makeFile(dir, name, 31);
    const kept = ["0123456789abcdef.json", "notes.json", "9f2c4a1be07d3355.txt", "9f2c4a1be07d33551.json"];
    makeFile(dir, kept[0]!, 29);
    for (const name of kept.slice(1)) makeFile(dir, name, 400);
    makeEntry(dir, "a folder", 400);

    const entry = pruneOneKind("judgements");
    expect(entry).toMatchObject({ scanned: 4, deleted: 3, bytesFreed: 300, leftAlone: 4, errors: [] });
    expect(fs.readdirSync(dir).sort()).toEqual([...kept, callName("a folder")].sort());
  });

  it("deletes the old folders of audits, and nothing else beside them", () => {
    const dir = path.join(tmpHome, "audits");
    fs.mkdirSync(dir);
    makeAudit(dir, "9f2c4a1be07d3355", 31);
    makeAudit(dir, "0123456789abcdef", 29);
    const others = ["my-notes", "9F2C4A1BE07D3355", "9f2c4a1be07d33551"];
    for (const name of process.platform === "linux" ? others : others.filter((n) => n !== "9F2C4A1BE07D3355")) makeAudit(dir, name, 400);
    makeFile(dir, "fedcba9876543210", 400);

    expect(pruneOneKind("audits")).toMatchObject({ scanned: 2, deleted: 1, errors: [] });
    expect(fs.readdirSync(dir)).toContain("0123456789abcdef");
    expect(fs.readdirSync(dir)).toContain("my-notes");
    expect(fs.readdirSync(dir)).toContain("fedcba9876543210");
    expect(fs.existsSync(path.join(dir, "9f2c4a1be07d33551"))).toBe(true);
    expect(fs.readdirSync(dir)).not.toContain("9f2c4a1be07d3355");
  });

  it("deletes the old folders of jobs, and nothing else beside them", () => {
    const dir = path.join(tmpHome, "jobs");
    fs.mkdirSync(dir);
    makeAudit(dir, "j-9f2c4a1be07d", 31);
    makeAudit(dir, "j-0123456789ab", 29);
    const others = ["my-notes", "j-9f2c4a1be07", "j-9f2c4a1be07d1", "9f2c4a1be07d3355", "j-9f2c4a1be07d.bak"];
    for (const name of others) makeAudit(dir, name, 400);
    makeFile(dir, "j-fedcba987654", 400);

    expect(pruneOneKind("jobs")).toMatchObject({ scanned: 2, deleted: 1, errors: [] });
    expect(fs.readdirSync(dir).sort()).toEqual([...others, "j-0123456789ab", "j-fedcba987654"].sort());
  });

  it("writes the prune-stamp.json with mode 0600 (POSIX)", () => {
    pruneAllArtifacts();
    const stamp = path.join(tmpHome, "prune-stamp.json");
    expect(fs.existsSync(stamp)).toBe(true);
    if (process.platform !== "win32") {
      const mode = fs.statSync(stamp).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const parsed = JSON.parse(fs.readFileSync(stamp, "utf8"));
    expect(parsed.schema_version).toBe("1.0.0");
    expect(typeof parsed.last_pruned_at).toBe("string");
  });

  it("skipStamp suppresses stamp file write", () => {
    pruneAllArtifacts({ skipStamp: true });
    const stamp = path.join(tmpHome, "prune-stamp.json");
    expect(fs.existsSync(stamp)).toBe(false);
  });
});

describe("pruneIfStale", () => {
  it("runs when no stamp exists", () => {
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    makeEntry(dir, "old", 60);
    const result = pruneIfStale();
    expect(result).not.toBeNull();
    expect(result!.totalDeleted).toBe(1);
  });

  it("skips when stamp is fresh (< 24h)", () => {
    fs.writeFileSync(
      path.join(tmpHome, "prune-stamp.json"),
      JSON.stringify({ last_pruned_at: new Date().toISOString() }),
    );
    const result = pruneIfStale();
    expect(result).toBeNull();
  });

  it("runs when stamp is stale (> 24h)", () => {
    const stale = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      path.join(tmpHome, "prune-stamp.json"),
      JSON.stringify({ last_pruned_at: stale }),
    );
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    makeEntry(dir, "old", 60);
    const result = pruneIfStale();
    expect(result).not.toBeNull();
    expect(result!.totalDeleted).toBe(1);
  });

  it("runs when stamp is malformed", () => {
    fs.writeFileSync(
      path.join(tmpHome, "prune-stamp.json"),
      "{ not valid json",
    );
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    makeEntry(dir, "old", 60);
    const result = pruneIfStale();
    expect(result).not.toBeNull();
  });
});

describe("renderPruneReport", () => {
  it("emits one summary line per kind plus totals", () => {
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    makeEntry(dir, "old", 60);
    const result = pruneAllArtifacts({ skipStamp: true });
    const lines = renderPruneReport(result);
    expect(lines.length).toBeGreaterThanOrEqual(8); // 6 kinds + blank + total
    expect(lines.some((l) => l.includes("sees"))).toBe(true);
    expect(lines[lines.length - 1]).toMatch(/Total:.*1 entries/);
  });

  it("notes retention disabled when set to 0", () => {
    process.env.AUDIT_SEES_RETENTION_DAYS = "0";
    const dir = path.join(tmpHome, "sees");
    fs.mkdirSync(dir);
    const result = pruneAllArtifacts({ skipStamp: true });
    const lines = renderPruneReport(result);
    expect(lines.some((l) => l.includes("retention disabled"))).toBe(true);
  });

  it("names the variable that turned retention off", () => {
    process.env.AUDIT_SEES_RETENTION_DAYS = "0";
    process.env.AUDIT_DIAGNOSE_RETENTION_DAYS = "0";
    try {
      fs.mkdirSync(path.join(tmpHome, "sees"));
      fs.mkdirSync(path.join(tmpHome, "diagnoses"));
      const lines = renderPruneReport(pruneAllArtifacts({ skipStamp: true }));
      expect(lines.find((l) => l.trim().startsWith("sees "))).toContain("(AUDIT_SEES_RETENTION_DAYS=0)");
      expect(lines.find((l) => l.trim().startsWith("diagnoses "))).toContain("(AUDIT_DIAGNOSE_RETENTION_DAYS=0)");
    } finally {
      delete process.env.AUDIT_DIAGNOSE_RETENTION_DAYS;
    }
  });
});

describe("formatBytes", () => {
  it("renders 0 as 0 B", () => {
    expect(formatBytes(0)).toBe("0 B");
  });

  it("renders kilobytes / megabytes / gigabytes", () => {
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1024 * 1024 * 5)).toBe("5.0 MB");
    expect(formatBytes(1024 * 1024 * 1024 * 12)).toBe("12 GB");
  });
});

describe("ARTIFACT_KINDS", () => {
  it("lists exactly the 9 artifact kinds", () => {
    expect(ARTIFACT_KINDS).toEqual([
      "sees",
      "acts",
      "extracts",
      "judges",
      "compares",
      "diagnoses",
      "judgements",
      "audits",
      "jobs",
    ]);
  });

  it.each(ARTIFACT_KINDS as readonly ArtifactKind[])(
    "kind %s round-trips through defaultArtifactDir + retentionDaysFor",
    (kind) => {
      expect(defaultArtifactDir(kind)).toBe(path.join(tmpHome, kind));
      expect(retentionDaysFor(kind)).toBe(30);
    },
  );
});
