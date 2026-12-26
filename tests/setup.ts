/**
 * Vitest global setup — runs in every test file's process or thread, before
 * the file's own imports.
 *
 * Two things a test run must not do: reuse results a previous run cached, and
 * write to the PixelCheck home of the person running it.
 *
 * The result cache is off by default, so primitive unit tests
 * (judge/extract/see) do not hit a cache from a previous run. Tests that
 * exercise the cache layer itself (tests/result-cache.test.ts) clear the env
 * var locally and pass an explicit `config.dbPath` to use a tmpdir SQLite
 * file, so this setup does not interfere with them.
 *
 * The home folder is a temporary one unless the caller set its own. It used
 * to be the real `~/.pixelcheck`: tests that drive a mocked model recorded
 * their invented tokens in the real spend ledger, where they counted toward
 * the day's real cap, and left thousands of result folders beside it. A test
 * that is about the home folder sets or clears `PIXELCHECK_HOME` itself.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll } from "vitest";

process.env.AUDIT_RESULT_CACHE_DISABLED = "1";

if (process.env.PIXELCHECK_HOME === undefined) {
  // Only named here: most files never write to it, and what writes creates it.
  // The name is short because tool replies that show it have a size limit.
  const home = path.join(os.tmpdir(), `pc-test-${randomBytes(6).toString("hex")}`);
  process.env.PIXELCHECK_HOME = home;
  afterAll(() => {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
}
