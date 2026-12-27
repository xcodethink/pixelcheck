/**
 * The example comment in docs/integration is what `pixelcheck diff` writes
 * today. It once showed emoji for months after the code had stopped using them.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("the example of a pull request comment", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-diff-fixture-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is up to date (npx tsx scripts/gen-diff-fixture.ts)", () => {
    const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
    execFileSync(process.execPath, [tsx, path.join(ROOT, "scripts", "gen-diff-fixture.ts")], { cwd: dir, stdio: "pipe" });
    for (const name of ["fixture-diff.md", "fixture-diff.json"]) {
      const text = (root: string) => fs.readFileSync(path.join(root, "docs", "integration", name), "utf8").replace(/\r\n/g, "\n");
      expect(text(dir), name).toBe(text(ROOT));
    }
  }, 60_000);
});
