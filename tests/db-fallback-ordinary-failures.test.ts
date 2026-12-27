/** A store PixelCheck can run without, when one use of it fails or its file turns out to be damaged later. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OptionalDatabase } from "../src/core/db-fallback.js";
import { getLogger } from "../src/core/logger.js";

const log = getLogger("db-fallback-ordinary");
let dir: string;
let dbPath: string;
let store: OptionalDatabase;
let warn: ReturnType<typeof vi.spyOn>;
const words = (): string[] => store.run("reading", ["(nothing)"], (db) => db.prepare("SELECT v FROM t").pluck().all() as string[]);
const add = (v: string): boolean => store.run("writing", false, (db) => db.prepare("INSERT INTO t VALUES (?)").run(v).changes === 1);
const said = (): string => warn.mock.calls.map((call: unknown[]) => String(call[1])).join("\n");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "db-ordinary-"));
  dbPath = path.join(dir, "store.db");
  store = new OptionalDatabase({ dbPath, migrations: [{ version: 1, up: "CREATE TABLE t (v TEXT);" }], log, label: "test-store" });
  warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  store.close();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a store that fails in use", () => {
  it("goes on being used after one statement failed on a good file, and says so once", () => {
    expect(add("one")).toBe(true);
    for (let i = 0; i < 2; i++) expect(store.run("counting", -1, (db) => db.prepare("SELECT count(*) FROM no_such_table").pluck().get() as number)).toBe(-1);
    expect(said()).toBe("test-store: counting failed; running without it");
    expect(words()).toEqual(["one"]);
    expect(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toEqual([]);
  });

  it("starts a new file when its own turns out to be damaged, and keeps the damaged one", () => {
    expect(add("one")).toBe(true);
    const damaged = Object.assign(new Error("database disk image is malformed"), { code: "SQLITE_CORRUPT" });
    expect(store.run("reading", "without it", () => { throw damaged; })).toBe("without it");
    expect(fs.readdirSync(dir).some((f) => f.startsWith("store.db.corrupt-"))).toBe(true);
    expect(said()).toContain("moved it aside and started a new one");
    expect(words()).toEqual([]);
    expect(add("two")).toBe(true);
    expect(words()).toEqual(["two"]);
  });

  // Windows does not rename a file that is open.
  it.skipIf(process.platform === "win32")("uses the new file at once when another process has replaced the damaged one", () => {
    expect(add("one")).toBe(true);
    const other = path.join(dir, "other.db");
    const damaged = Object.assign(new Error("malformed"), { code: "SQLITE_CORRUPT" });
    store.run("reading", null, (db) => {
      db.pragma("wal_checkpoint(TRUNCATE)");
      const theirs = new OptionalDatabase({ dbPath: other, migrations: [{ version: 1, up: "CREATE TABLE t (v TEXT);" }], log, label: "other" });
      theirs.run("writing", null, (d) => d.prepare("INSERT INTO t VALUES ('theirs')").run());
      theirs.close();
      fs.renameSync(dbPath, path.join(dir, "moved-by-the-other"));
      for (const suffix of ["-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
      fs.renameSync(other, dbPath);
      throw damaged;
    });
    expect(words()).toEqual(["theirs"]);
    expect(fs.readdirSync(dir).filter((f) => f.includes(".corrupt-"))).toEqual([]);
  });
});
