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
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { deleteAtExit, isDeleteAtExitListener, keepAtExit } from "../src/core/delete-at-exit.js";

function runProbe(mode: "pending" | "kept" | "browser"): { status: number | null; dir: string } {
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

  it("deletes it after a browser that is killed in a later exit listener, not before", () => {
    const { status, dir } = runProbe("browser");
    expect(status).toBe(130);
    expect(dir).toContain("pixelcheck-profile-probe-");
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(`${dir}-also`)).toBe(false);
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

/**
 * A stop signal when nothing else listens for it. Before the browser starts
 * and after it closed, no Playwright handler is there, and Node ends the
 * process on SIGINT or SIGTERM without an "exit" event. While a folder is
 * pending, it is deleted on the signal too, and the process still ends as
 * the signal ends it. Windows does not run handlers for SIGTERM sent this
 * way (it ends the process outright), so these run elsewhere.
 */
describe.skipIf(process.platform === "win32")("folders deleted on a stop signal", () => {
  function signalProbe(mode: "alone" | "other" | "kept" | "closing"): Promise<{
    dir: string;
    out: string;
    code: number | null;
    signal: NodeJS.Signals | null;
  }> {
    return new Promise((resolve, reject) => {
      // One process, so the signal reaches the probe itself.
      const child = spawn(process.execPath, ["--import", "tsx", path.resolve("tests/fixtures/delete-at-exit/signal-probe.ts"), mode], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      let out = "";
      let sent = false;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`the probe did not end: ${out}`));
      }, 30_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        out += chunk;
        if (!sent && out.includes("\n")) {
          sent = true;
          child.kill("SIGTERM");
        }
      });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ dir: out.split("\n")[0]!.trim(), out, code, signal });
      });
    });
  }

  it("deletes a pending folder and still ends the process by the signal", async () => {
    const r = await signalProbe("alone");
    expect(r.dir).toContain("pixelcheck-profile-probe-");
    expect(r.signal).toBe("SIGTERM");
    expect(fs.existsSync(r.dir)).toBe(false);
  }, 60_000);

  it("leaves the ending to another listener, and deletes the folder when the process exits", async () => {
    const r = await signalProbe("other");
    expect(r.out).toContain("other listener ran");
    expect(r.code).toBe(0);
    expect(r.signal).toBeNull();
    expect(fs.existsSync(r.dir)).toBe(false);
  }, 60_000);

  it("deletes the folder only after another listener has ended the process, so a browser closing cannot leave it written", async () => {
    const r = await signalProbe("closing");
    expect(r.code).toBe(0);
    expect(fs.existsSync(r.dir)).toBe(false);
  }, 60_000);

  it("does not listen once no folder is pending: the signal ends the process as before", async () => {
    const r = await signalProbe("kept");
    try {
      expect(r.signal).toBe("SIGTERM");
      expect(fs.existsSync(path.join(r.dir, "Cookies"))).toBe(true);
    } finally {
      fs.rmSync(r.dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("listening for stop signals", () => {
  it("listens only while a folder is pending", () => {
    const before = ["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-profile-unit-"));
    try {
      deleteAtExit(dir);
      expect(["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s))).toEqual(before.map((n) => n + 1));
      expect(process.listeners("SIGTERM").some((l) => isDeleteAtExitListener(l))).toBe(true);
      keepAtExit(dir);
      expect(["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s))).toEqual(before);
    } finally {
      keepAtExit(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
