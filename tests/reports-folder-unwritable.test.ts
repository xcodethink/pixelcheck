/**
 * When the reports folder cannot be created, the error says which folder
 * is not writable and how to choose another, instead of Node's
 * "ENOENT: no such file or directory, mkdir '/reports/mcp'", which reads
 * as if the folder were only missing.
 *
 * The read-only cases use a folder made read-only with chmod; not on
 * Windows, where chmod does not stop a folder being written, and not as
 * root, who can write anyway. The permission-code cases stand in for a
 * rule the access check cannot see (an ACL on Windows) by making mkdir
 * refuse, and run everywhere.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clipFirstLine, describeError } from "../src/core/error-text.js";
import { claimRunDir } from "../src/core/runner.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync) };
});

const canTest = process.platform !== "win32" && process.getuid?.() !== 0;
const workingDirAdvice =
  "Run from a folder you can write to, give the CLI another folder with --out, " +
  "or set the MCP server's working directory (cwd) in the client's configuration.";

const realMkdir = vi.mocked(fs.mkdirSync).getMockImplementation()!;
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
  vi.mocked(fs.mkdirSync).mockImplementation(realMkdir);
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

/** Make mkdir of `dir` fail with `code`, as a rule the access check cannot see would. */
function refuseMkdir(dir: string, code: string): void {
  vi.mocked(fs.mkdirSync).mockImplementation(((target: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
    if (path.resolve(String(target)) === dir) {
      throw Object.assign(new Error(`${code}: refused, mkdir '${dir}'`), { code });
    }
    return realMkdir(target, options);
  }) as typeof fs.mkdirSync);
}

function codeIn(message: string): string {
  return (/\((E[A-Z]+)\)/.exec(message) ?? [])[1] ?? "none";
}

describe.runIf(canTest)("a reports folder that cannot be created", () => {
  it("under the working directory: names the folder that is not writable and how to choose another", () => {
    vi.spyOn(process, "cwd").mockReturnValue(readOnly);
    const dir = path.join(readOnly, "reports", "mcp");
    const err = failure(dir);
    const code = codeIn(err.message);
    expect(err.message).toBe(
      `Could not create the reports folder: ${readOnly} is not writable by this process (${code}).\n` +
        `The reports folder is ${dir}. Reports go under the working directory, ${readOnly}. ${workingDirAdvice}`,
    );
    expect(code).toMatch(/^E[A-Z]+$/);
  });

  it("elsewhere: names the folder and says to choose a writable one", () => {
    const dir = path.join(readOnly, "reports");
    const err = failure(dir);
    expect(err.message).toBe(
      `Could not create the reports folder: ${readOnly} is not writable by this process (${codeIn(err.message)}).\n` +
        `The reports folder is ${dir}. Choose a folder this process can write to.`,
    );
    expect(err.message).not.toContain("ENOENT: no such file or directory");
  });

  it("an MCP reply keeps the folder and the advice, not only the first 200 characters", () => {
    vi.spyOn(process, "cwd").mockReturnValue(readOnly);
    const dir = path.join(readOnly, "reports", "mcp");
    // What the MCP server replies for a tool that threw (src/mcp/server.ts).
    const reply = clipFirstLine(`audit_url failed: ${describeError(failure(dir))}`);
    expect(reply).toContain(`The reports folder is ${dir}.`);
    expect(reply).toContain(workingDirAdvice);
  });
});

describe("a reports folder that mkdir refuses", () => {
  it.each(["EACCES", "EPERM", "EROFS"])(
    "%s names the folder it was creating in, even where the access check passes",
    (code) => {
      const dir = path.join(tmp, "reports");
      refuseMkdir(dir, code);
      expect(failure(dir).message).toBe(
        `Could not create the reports folder: ${tmp} is not writable by this process (${code}).\n` +
          `The reports folder is ${dir}. Choose a folder this process can write to.`,
      );
    },
  );

  it("a folder that exists is used as it is, even where mkdir refuses it (a drive root on Windows)", () => {
    refuseMkdir(tmp, "EPERM");
    const { runDir } = claimRunDir(tmp, "2026-12-22_090000", "mcp");
    expect(path.dirname(runDir)).toBe(tmp);
    expect(fs.statSync(runDir).isDirectory()).toBe(true);
  });

  it("another error keeps Node's message", () => {
    const dir = path.join(tmp, "reports");
    refuseMkdir(dir, "ENOSPC");
    expect(failure(dir).message).toBe(
      `Could not create the reports folder: ENOSPC: refused, mkdir '${dir}'\n` +
        `The reports folder is ${dir}. Choose a folder this process can write to.`,
    );
  });
});
