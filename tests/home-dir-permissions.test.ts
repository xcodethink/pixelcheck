/**
 * PixelCheck's data directory holds cached page content, extracted data,
 * the spend ledger and, optionally, a `.env` with an API key. On a shared
 * machine none of it should be readable by other users.
 *
 * Measured on a real install before this was fixed: the directory was 0755
 * and `result-cache.db` (with its `-wal` and `-shm` files), `plan-cache.db`,
 * `memory.db` and `cost-ledger.json` were 0644.
 *
 * POSIX permissions only: on Windows these checks are skipped, because
 * access there is governed by ACLs that mode bits do not describe.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { securePixelcheckHome } from "../src/core/home-dir.js";
import { openManagedDatabase } from "../src/core/db-migrate.js";
import { CostGuard } from "../src/core/cost-guard.js";

const posix = process.platform !== "win32";
const MIGRATIONS = [{ version: 1, up: "CREATE TABLE t (x INTEGER);" }];

function mode(p: string): number {
  return fs.statSync(p).mode & 0o777;
}

let workspace: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "home-perms-"));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe.runIf(posix)("new private files are created owner-only", () => {
  it("a new database file is 0600 in a 0700 directory", () => {
    const dbPath = path.join(workspace, "data", "result-cache.db");
    const db = openManagedDatabase({ dbPath, migrations: MIGRATIONS });
    try {
      expect(mode(path.dirname(dbPath))).toBe(0o700);
      expect(mode(dbPath)).toBe(0o600);
      // SQLite gives the WAL files the main file's permissions.
      db.exec("INSERT INTO t VALUES (1);");
      for (const side of [`${dbPath}-wal`, `${dbPath}-shm`]) {
        if (fs.existsSync(side)) expect(mode(side), side).toBe(0o600);
      }
    } finally {
      db.close();
    }
  });

  it("an existing database file keeps the permissions its owner chose", () => {
    const dbPath = path.join(workspace, "custom.db");
    fs.writeFileSync(dbPath, "");
    fs.chmodSync(dbPath, 0o640);
    const db = openManagedDatabase({ dbPath, migrations: MIGRATIONS });
    db.close();
    expect(mode(dbPath)).toBe(0o640);
  });

  it("a database path that is a link to a missing file gets its target created 0600", () => {
    // SQLite follows the link; without this the target was created with the
    // process umask (usually 0644), and the startup repair, which does not
    // follow links, never tightened it.
    const target = path.join(workspace, "elsewhere", "result-cache.db");
    fs.mkdirSync(path.dirname(target), { mode: 0o700 });
    const dbPath = path.join(workspace, "data", "result-cache.db");
    fs.mkdirSync(path.dirname(dbPath), { mode: 0o700 });
    fs.symlinkSync(target, dbPath);
    const db = openManagedDatabase({ dbPath, migrations: MIGRATIONS });
    db.close();
    expect(fs.lstatSync(dbPath).isSymbolicLink()).toBe(true);
    expect(mode(target)).toBe(0o600);
  });

  it("a database path that is a link to an existing file leaves that file as it is", () => {
    const target = path.join(workspace, "shared.db");
    fs.writeFileSync(target, "");
    fs.chmodSync(target, 0o640);
    const dbPath = path.join(workspace, "linked.db");
    fs.symlinkSync(target, dbPath);
    const db = openManagedDatabase({ dbPath, migrations: MIGRATIONS });
    db.close();
    expect(mode(target)).toBe(0o640);
  });

  it("the spend ledger is written 0600", () => {
    const ledgerPath = path.join(workspace, "home", "cost-ledger.json");
    const guard = new CostGuard({ ledgerPath, disabled: false });
    guard.recordUsage("claude-sonnet-4-6", 1000, 100);
    expect(fs.existsSync(ledgerPath)).toBe(true);
    expect(mode(ledgerPath)).toBe(0o600);
  });
});

describe.runIf(posix)("securePixelcheckHome", () => {
  it("tightens what PixelCheck keeps in its directory and reports it", () => {
    const home = path.join(workspace, ".pixelcheck");
    fs.mkdirSync(path.join(home, "sees"), { recursive: true });
    fs.chmodSync(home, 0o755);
    fs.chmodSync(path.join(home, "sees"), 0o755);
    const files = ["result-cache.db", "result-cache.db-wal", "result-cache.db-shm", "plan-cache.db", "memory.db", "cost-ledger.json", ".env"];
    for (const f of files) {
      fs.writeFileSync(path.join(home, f), "x");
      fs.chmodSync(path.join(home, f), 0o644);
    }

    const changed = securePixelcheckHome(home, { isDefaultLocation: true });

    expect(mode(home)).toBe(0o700);
    expect(mode(path.join(home, "sees"))).toBe(0o700);
    for (const f of files) expect(mode(path.join(home, f)), f).toBe(0o600);
    expect(changed).toContain(home);
    expect(changed).toContain(path.join(home, ".env"));
  });

  it("leaves alone what PixelCheck did not create", () => {
    // PIXELCHECK_HOME can point anywhere, including a folder with other files.
    const home = path.join(workspace, "shared");
    fs.mkdirSync(path.join(home, "photos"), { recursive: true });
    fs.chmodSync(home, 0o755);
    fs.chmodSync(path.join(home, "photos"), 0o755);
    fs.writeFileSync(path.join(home, "notes.txt"), "x");
    fs.chmodSync(path.join(home, "notes.txt"), 0o644);
    fs.writeFileSync(path.join(home, "result-cache.db"), "x");
    fs.chmodSync(path.join(home, "result-cache.db"), 0o644);

    securePixelcheckHome(home, { isDefaultLocation: false });

    expect(mode(home)).toBe(0o755);
    expect(mode(path.join(home, "photos"))).toBe(0o755);
    expect(mode(path.join(home, "notes.txt"))).toBe(0o644);
    expect(mode(path.join(home, "result-cache.db"))).toBe(0o600);
  });

  it("does not follow a symbolic link", () => {
    const home = path.join(workspace, ".pixelcheck");
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const outside = path.join(workspace, "outside.json");
    fs.writeFileSync(outside, "x");
    fs.chmodSync(outside, 0o644);
    fs.symlinkSync(outside, path.join(home, "cost-ledger.json"));

    securePixelcheckHome(home, { isDefaultLocation: true });

    expect(mode(outside)).toBe(0o644);
  });

  it("returns nothing and changes nothing when everything is already private", () => {
    const home = path.join(workspace, ".pixelcheck");
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, "result-cache.db"), "x", { mode: 0o600 });
    expect(securePixelcheckHome(home, { isDefaultLocation: true })).toEqual([]);
  });

  it("does not create a missing directory", () => {
    const home = path.join(workspace, "never-used");
    expect(securePixelcheckHome(home, { isDefaultLocation: true })).toEqual([]);
    expect(fs.existsSync(home)).toBe(false);
  });
});
