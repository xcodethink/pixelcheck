/**
 * Retention prune deletes only the call directories PixelCheck made.
 *
 * Each `AUDIT_<KIND>_DIR` variable can point at any folder. Prune used to
 * delete every entry in it older than the retention window, by age alone:
 * with `AUDIT_SEES_DIR=./screenshots`, a server start removed the user's
 * own month-old files and folders, with one info-level log line.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ARTIFACT_KINDS,
  isCallDirName,
  pruneOneKind,
  pruneIfStale,
  renderPruneReport,
  pruneAllArtifacts,
} from "../src/core/artifacts-prune.js";

const DAY = 24 * 60 * 60 * 1000;

let home: string;
let shared: string;
let savedEnv: NodeJS.ProcessEnv;

function age(p: string, days: number): void {
  const past = new Date(Date.now() - days * DAY);
  fs.utimesSync(p, past, past);
}

/** A directory named the way `see` names a call's directory. */
function callDir(dir: string, days: number): string {
  const name = `${new Date(Date.now() - days * DAY).toISOString().replace(/[:.]/g, "-")}-${Math.floor(
    Math.random() * 0xffffff,
  )
    .toString(16)
    .padStart(6, "0")}`;
  const full = path.join(dir, name);
  fs.mkdirSync(full);
  fs.writeFileSync(path.join(full, "screenshot.png"), Buffer.alloc(64));
  age(path.join(full, "screenshot.png"), days);
  age(full, days);
  return full;
}

beforeEach(() => {
  savedEnv = { ...process.env };
  home = fs.mkdtempSync(path.join(os.tmpdir(), "prune-own-"));
  shared = path.join(home, "screenshots");
  fs.mkdirSync(shared);
  process.env.PIXELCHECK_HOME = home;
  for (const k of ARTIFACT_KINDS) {
    const stem = k === "diagnoses" ? "DIAGNOSE" : k.toUpperCase();
    delete process.env[`AUDIT_${stem}_DIR`];
    delete process.env[`AUDIT_${stem}_RETENTION_DAYS`];
  }
  process.env.AUDIT_SEES_DIR = shared;
});

afterEach(() => {
  process.env = savedEnv;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("prune in a folder that holds other things", () => {
  it("deletes old call directories and leaves the user's own files and folders", () => {
    const oldCall = callDir(shared, 45);
    const newCall = callDir(shared, 2);
    fs.mkdirSync(path.join(shared, "design-refs"));
    fs.writeFileSync(path.join(shared, "design-refs", "hero.png"), Buffer.alloc(32));
    age(path.join(shared, "design-refs"), 45);
    fs.writeFileSync(path.join(shared, "notes.md"), "notes");
    age(path.join(shared, "notes.md"), 45);

    const entry = pruneOneKind("sees");

    expect(fs.existsSync(oldCall)).toBe(false);
    expect(fs.existsSync(newCall)).toBe(true);
    expect(fs.existsSync(path.join(shared, "design-refs", "hero.png"))).toBe(true);
    expect(fs.existsSync(path.join(shared, "notes.md"))).toBe(true);
    expect(entry.deleted).toBe(1);
    expect(entry.leftAlone).toBe(2);
  });

  it("leaves a file whose name looks like a call directory", () => {
    const name = "2026-01-01T00-00-00-000Z-abcdef";
    fs.writeFileSync(path.join(shared, name), "not a directory");
    age(path.join(shared, name), 90);
    pruneOneKind("sees");
    expect(fs.existsSync(path.join(shared, name))).toBe(true);
  });

  it("leaves a link whose name looks like a call directory, and what it points to", () => {
    const target = path.join(home, "elsewhere");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "keep.txt"), "keep");
    const link = path.join(shared, "2026-01-01T00-00-00-000Z-abcdef");
    fs.symlinkSync(target, link, "dir");
    pruneOneKind("sees", { now: () => new Date(Date.now() + 365 * DAY) });
    expect(fs.existsSync(path.join(target, "keep.txt"))).toBe(true);
  });

  it("runs the same way when the MCP server prunes on start", () => {
    fs.writeFileSync(path.join(shared, "notes.md"), "notes");
    age(path.join(shared, "notes.md"), 45);
    const oldCall = callDir(shared, 45);
    const result = pruneIfStale();
    expect(result).not.toBeNull();
    expect(fs.existsSync(path.join(shared, "notes.md"))).toBe(true);
    expect(fs.existsSync(oldCall)).toBe(false);
  });

  it("says in the report how many other entries it left alone", () => {
    fs.writeFileSync(path.join(shared, "notes.md"), "notes");
    callDir(shared, 45);
    const lines = renderPruneReport(pruneAllArtifacts({ skipStamp: true }));
    expect(lines.join("\n")).toContain("left 1 other entry alone (not made by PixelCheck)");
  });
});

describe("isCallDirName", () => {
  it("accepts the name every primitive gives a call", () => {
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-0a1b2c`;
    expect(isCallDirName(name)).toBe(true);
  });

  it.each([
    "design-refs",
    "notes.md",
    "2026-01-01",
    "2026-01-01T00-00-00-000Z",
    "2026-01-01T00-00-00-000Z-ABCDEF",
    "2026-01-01T00-00-00-000Z-abcdef.bak",
    "x2026-01-01T00-00-00-000Z-abcdef",
  ])("rejects %s", (name) => {
    expect(isCallDirName(name)).toBe(false);
  });
});
