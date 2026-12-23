/**
 * A unit's browser profile is deleted when the process exits before the
 * unit does.
 *
 * The profile holds the cookies of the sites a unit visited. The unit
 * deletes it when it ends, but a stop signal can end the process first:
 * Playwright's SIGINT handler and the MCP server's SIGTERM handler call
 * process.exit, and the profile stayed in the temporary folder. It is now
 * deleted from the process's "exit" event as well.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

function runProbe(mode: "pending" | "kept"): { status: number | null; dir: string } {
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const r = spawnSync(process.execPath, [tsxCli, path.resolve("tests/fixtures/delete-at-exit/probe.ts"), mode], {
    encoding: "utf8",
    timeout: 30_000,
  });
  return { status: r.status, dir: r.stdout.trim() };
}

describe("folders deleted at exit", () => {
  it("deletes a profile still pending when the process exits", () => {
    const { status, dir } = runProbe("pending");
    expect(status).toBe(130);
    expect(dir).toContain("pixelcheck-profile-probe-");
    expect(fs.existsSync(dir)).toBe(false);
  }, 60_000);

  it("leaves a folder its owner took back", () => {
    const { status, dir } = runProbe("kept");
    try {
      expect(status).toBe(130);
      expect(fs.existsSync(path.join(dir, "Cookies"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
