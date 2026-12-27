/** A password store's own program that answers too much, says nothing, or is no longer waited for. */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CallCancelledError, runInCallScope } from "../src/core/call-scope.js";
import { VaultError } from "../src/core/vault/errors.js";
import { complaintOf, findProgram, runProgram } from "../src/core/vault/program.js";

const node = (code: string, limitMs = 20_000) => runProgram("The store", process.execPath, ["-e", code], { limitMs });
afterEach(() => vi.unstubAllEnvs());

describe("a store's program", () => {
  it("that answers with far more than a password is stopped, and its answer is not used", async () => {
    // It would go on for as long as it is read.
    await expect(node("const more = () => process.stdout.write('x'.repeat(65536), more); more()")).rejects.toThrow("The store gave an answer that is too long to be a password.");
  });

  it("is not started for a call that is cancelled already", async () => {
    const mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "vault-program-")), "ran");
    const run = runInCallScope(AbortSignal.abort(), () => node(`require("fs").writeFileSync(${JSON.stringify(mark)}, "")`));
    await expect(run).rejects.toBeInstanceOf(CallCancelledError);
    expect(fs.existsSync(mark)).toBe(false);
    fs.rmSync(path.dirname(mark), { recursive: true, force: true });
  });

  it("is ended when the call is cancelled while it waits for the person", async () => {
    const call = new AbortController();
    const run = runInCallScope(call.signal, () => node("setInterval(() => {}, 1000)"));
    setTimeout(() => call.abort(), 50);
    await expect(run).rejects.toBeInstanceOf(CallCancelledError);
  });

  it("that does not end is told apart from one that cannot be started", async () => {
    await expect(node("setInterval(() => {}, 1000)", 50)).rejects.toThrow(/did not answer within 1 s\. It may be waiting for your user to unlock it/);
    const missing = runProgram("The store", path.join(os.tmpdir(), "no-such-program"), [], { limitMs: 5_000 });
    await expect(missing).rejects.toThrow("The store could not be started: ENOENT.");
    await expect(missing).rejects.toBeInstanceOf(VaultError);
  });

  it("that fails without a word is told by its exit code, and otherwise by its first line", async () => {
    expect(complaintOf(await node("process.exit(4)"))).toBe("it ended with code 4");
    expect(complaintOf(await node("console.error('\\n  locked  \\nmore'); process.exit(4)"))).toBe("locked");
  });

  it("is looked for in the folders of PATH, but not in those a project adds", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-path-"));
    const own = path.join(root, "node_modules", ".bin");
    const system = path.join(root, "bin");
    const file = process.platform === "win32" ? "keeper.exe" : "keeper";
    for (const dir of [own, system]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, file), "", { mode: 0o755 });
    }
    vi.stubEnv("PATH", [own, "relative/bin", ""].join(path.delimiter));
    expect(findProgram("keeper")).toBeUndefined();
    vi.stubEnv("PATH", [own, system].join(path.delimiter));
    expect(findProgram("keeper")).toBe(path.join(system, file));
    vi.stubEnv("PATH", undefined);
    expect(findProgram("keeper")).toBeUndefined();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
