/**
 * Cache rows are tied to the release that wrote them, not only to the
 * result contract.
 *
 * A release can fix how a value is computed without changing its shape, so
 * the contract version stays put. If rows were keyed on the contract alone,
 * the first call after upgrading would be served the value the previous
 * release cached, for up to a full TTL. This file pins the package version
 * through a mock so it can play "upgrade" inside one test.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";

const pkg = vi.hoisted(() => ({ version: "3.0.0" }));
vi.mock("../src/core/version.js", () => ({ getPackageVersion: () => pkg.version }));

import {
  cacheEntryVersion,
  lookupCache,
  pruneCache,
  storeCache,
  _resetCacheForTests,
} from "../src/core/result-cache.js";
import { RESULT_SCHEMA_VERSION } from "../src/core/result-schema.js";

const require = createRequire(import.meta.url);

let dbPath: string;

function setRowVersion(version: string): void {
  const Database = require("better-sqlite3");
  const db = new Database(dbPath);
  db.prepare(`UPDATE result_cache SET schema_version = ?`).run(version);
  db.close();
}

beforeEach(() => {
  _resetCacheForTests();
  delete process.env.AUDIT_RESULT_CACHE_DISABLED;
  pkg.version = "3.0.0";
  dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "result-cache-version-")), "cache.db");
});

afterEach(() => {
  _resetCacheForTests();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
});

describe("result cache — rows are stamped with contract and release", () => {
  it("stamps <contract>+pixelcheck.<package version>", () => {
    expect(cacheEntryVersion()).toBe(`${RESULT_SCHEMA_VERSION}+pixelcheck.3.0.0`);
  });

  it("serves a row back to the release that wrote it", () => {
    storeCache({ key: "k", primitive: "see", value: { v: 1 }, config: { dbPath } });
    expect(lookupCache({ key: "k", config: { dbPath } }).hit).toBe(true);
  });

  it("does not serve a row written by the previous release under the same contract", () => {
    storeCache({ key: "k", primitive: "see", value: { v: "computed by 3.0.0" }, config: { dbPath } });
    pkg.version = "3.1.0";
    _resetCacheForTests();
    expect(lookupCache({ key: "k", config: { dbPath } }).hit).toBe(false);
  });

  it("does not serve a row written before rows carried a release (bare contract version)", () => {
    storeCache({ key: "k", primitive: "see", value: { v: 1 }, config: { dbPath } });
    setRowVersion(RESULT_SCHEMA_VERSION);
    _resetCacheForTests();
    expect(lookupCache({ key: "k", config: { dbPath } }).hit).toBe(false);
  });

  it("does not serve a row written under the 1.4.0 contract", () => {
    storeCache({ key: "k", primitive: "see", value: { v: 1 }, config: { dbPath } });
    setRowVersion("1.4.0");
    _resetCacheForTests();
    expect(lookupCache({ key: "k", config: { dbPath } }).hit).toBe(false);
  });

  it("prunes rows from another release", () => {
    storeCache({ key: "old", primitive: "see", value: { v: 1 }, config: { dbPath } });
    pkg.version = "3.1.0";
    _resetCacheForTests();
    storeCache({ key: "new", primitive: "see", value: { v: 2 }, config: { dbPath } });
    _resetCacheForTests();
    expect(pruneCache({ dbPath }).removed).toBe(1);
    expect(lookupCache({ key: "new", config: { dbPath } }).hit).toBe(true);
  });
});
