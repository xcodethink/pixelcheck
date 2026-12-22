/**
 * When the reports folder cannot be created, the error says which folder
 * is not writable and how to choose another, instead of Node's
 * "ENOENT: no such file or directory, mkdir '/reports/mcp'", which reads
 * as if the folder were only missing.
 *
 * A read-only folder made with chmod; not on Windows, where chmod does not
 * stop a folder being written, and not as root, who can write anyway.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { claimRunDir } from "../src/core/runner.js";

const canTest = process.platform !== "win32" && process.getuid?.() !== 0;

let tmp: string;
let readOnly: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "reports-ro-"));
  readOnly = path.join(tmp, "ro");
  fs.mkdirSync(readOnly);
  fs.chmodSync(readOnly, 0o500);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.chmodSync(readOnly, 0o700);
  fs.rmSync(tmp, { recursive: true, force: true });
});

function failure(outputRoot: string): Error {
  try {
    claimRunDir(outputRoot, "2026-12-22_090000", "mcp");
  } catch (err) {
    return err as Error;
  }
  throw new Error("claimRunDir did not throw");
}

describe.runIf(canTest)("a reports folder that cannot be created", () => {
  it("under the working directory: names the folder that is not writable and how to choose another", () => {
    vi.spyOn(process, "cwd").mockReturnValue(readOnly);
    const err = failure(path.join(readOnly, "reports", "mcp"));
    expect(err.message).toMatch(
      new RegExp(`^Could not create the reports folder ${escape(path.join(readOnly, "reports", "mcp"))}: ${escape(readOnly)} is not writable by this process \\(E[A-Z]+\\)\\. `),
    );
    expect(err.message).toContain(
      `Reports go under the working directory, ${readOnly}. Run from a folder you can write to, give the CLI another folder with --out, ` +
        "or set the MCP server's working directory (cwd) in the client's configuration.",
    );
  });

  it("elsewhere: names the folder and says to choose a writable one", () => {
    const err = failure(path.join(readOnly, "reports"));
    expect(err.message).toBe(
      `Could not create the reports folder ${path.join(readOnly, "reports")}: ${readOnly} is not writable by this process (${(err.message.match(/\((E[A-Z]+)\)/) ?? [])[1]}). ` +
        "Choose a folder this process can write to.",
    );
    expect(err.message).not.toContain("ENOENT: no such file or directory");
  });
});

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
