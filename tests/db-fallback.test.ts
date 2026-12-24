/**
 * A store file another process holds for a while, and a damaged file another
 * process is moving aside at the same time.
 *
 * The plan cache and agent memory run without their file when it cannot be
 * opened. A file another process holds (SQLite's busy wait, or the lock
 * around the first switch to WAL, ran out) is tried again on the next use;
 * only a file that cannot be used at all turns the store off. A damaged file
 * is moved aside only when the path still names the file found damaged: a
 * new file another process started in the meantime is put back.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const renameSync = vi.fn(actual.renameSync);
  return { ...actual, renameSync, default: { ...actual, renameSync } };
});

vi.mock("../src/core/db-migrate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/core/db-migrate.js")>();
  return { ...actual, openManagedDatabase: vi.fn(actual.openManagedDatabase) };
});

import * as fs from "node:fs";
import { MigrationVersionError, openManagedDatabase } from "../src/core/db-migrate.js";
import { fileIdOf, OptionalDatabase, setAsideCorruptFile } from "../src/core/db-fallback.js";
import { FileLockTimeout } from "../src/core/file-lock.js";
import { getLogger } from "../src/core/logger.js";

const log = getLogger("db-fallback-test");
const migrations = [{ version: 1, up: "CREATE TABLE t (v TEXT);" }];

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-fallback-"));
  dbPath = path.join(dir, "store.db");
  vi.spyOn(log, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.mocked(openManagedDatabase).mockReset();
  vi.mocked(fs.renameSync).mockReset();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function restoreRealImplementations(): Promise<typeof import("node:fs")> {
  const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
  const realDb = await vi.importActual<typeof import("../src/core/db-migrate.js")>("../src/core/db-migrate.js");
  vi.mocked(fs.renameSync).mockImplementation(realFs.renameSync);
  vi.mocked(openManagedDatabase).mockImplementation(realDb.openManagedDatabase);
  return realFs;
}

function store(): OptionalDatabase {
  return new OptionalDatabase({ dbPath, migrations, log, label: "test-store" });
}

describe("a store whose file another process holds", () => {
  for (const [name, error] of [
    ["the lock around the first switch to WAL", new FileLockTimeout("store.db.init.lock", 5000)],
    ["SQLite's busy wait", Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })],
  ] as const) {
    it(`is tried again on its next use (${name} ran out)`, async () => {
      await restoreRealImplementations();
      vi.mocked(openManagedDatabase).mockImplementationOnce(() => {
        throw error;
      });
      const s = store();
      try {
        expect(s.run("read", "without it", () => "with it")).toBe("without it");
        expect(s.run("read", "without it", () => "with it")).toBe("with it");
      } finally {
        s.close();
      }
    });
  }

  it("stays off for a file that cannot be used at all", async () => {
    await restoreRealImplementations();
    vi.mocked(openManagedDatabase).mockImplementationOnce(() => {
      throw new MigrationVersionError("the file is at version 99");
    });
    const s = store();
    try {
      expect(s.run("read", "without it", () => "with it")).toBe("without it");
      expect(s.run("read", "without it", () => "with it")).toBe("without it");
    } finally {
      s.close();
    }
  });
});

describe("moving a damaged file aside", () => {
  const asideFiles = () => fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"));

  it("puts back a new file another process started between the check and the move", async () => {
    const realFs = await restoreRealImplementations();
    fs.writeFileSync(dbPath, "This is not a SQLite database.");
    const damaged = fileIdOf(dbPath);
    vi.mocked(fs.renameSync).mockImplementationOnce((from, to) => {
      // Another process moves the damaged file aside and starts a new one.
      realFs.renameSync(dbPath, path.join(dir, "moved-by-the-other-process"));
      realFs.writeFileSync(dbPath, "the other process's new file");
      realFs.renameSync(from, to);
    });
    expect(setAsideCorruptFile(dbPath, damaged, new Error("file is not a database"), log, "test-store")).toBe(true);
    expect(fs.readFileSync(dbPath, "utf8")).toBe("the other process's new file");
    expect(asideFiles()).toEqual([]);
  });

  it("leaves a file it did not identify when it failed where it is", async () => {
    await restoreRealImplementations();
    fs.writeFileSync(dbPath, "This is not a SQLite database.");
    expect(setAsideCorruptFile(dbPath, null, new Error("file is not a database"), log, "test-store")).toBe(false);
    expect(fs.readFileSync(dbPath, "utf8")).toBe("This is not a SQLite database.");
    expect(asideFiles()).toEqual([]);
  });
});
