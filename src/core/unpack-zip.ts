/**
 * Unpack a downloaded browser with the system's archiver, without blocking
 * the process and within a time limit.
 *
 * Playwright's own extractor can hang for good on some macOS machines (see
 * browser-install.ts), so `unzip` or `tar` does the work; see
 * {@link unzipCommands} for which comes first.
 *
 * The archiver runs as a child process that is waited for, so an MCP server
 * goes on answering other calls. It is stopped when it takes longer than the
 * limit, and when this process ends: it would otherwise go on writing to a
 * folder that nobody will use or delete.
 *
 * Paths inside the archive: `unzip` skips `../` entries and `tar` refuses
 * them and absolute paths. The archive itself comes from a fixed list of
 * hosts (`assertTrustedDownloadUrl`).
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { deleteAtExit, keepAtExit } from "./delete-at-exit.js";
import { getLogger } from "./logger.js";
import { pidInUse } from "./process-identity.js";
import { windowsProgram } from "./windows-program.js";

const log = getLogger("unpack-zip");

/** The most time one archive may take, over both archivers. A browser takes 2 to 20 seconds. */
export const UNPACK_LIMIT_MS = 120_000;

let limitMs = UNPACK_LIMIT_MS;

/** Test seam: a shorter limit; null puts the real one back. */
export function _setUnpackLimitForTests(ms: number | null): void {
  limitMs = ms ?? UNPACK_LIMIT_MS;
}

/** How long a stopped archiver may take to be gone before it is no longer waited for. */
const STOP_WAIT_MS = 5_000;

/** How much of what an archiver printed goes into the error. */
const REASON_CHARS = 200;

class UnpackTimeout extends Error {}

/**
 * The commands that can unpack a zip on `platform`, in the order to try.
 *
 * Linux ships `unzip`, and its GNU `tar` cannot read zips; macOS ships both,
 * its `tar` being bsdtar, which can. Windows ships bsdtar as `tar.exe` and is
 * asked for it by its full path: in Git Bash, `unzip` and `tar` are Git's
 * own, which do not read a Windows path or a zip.
 */
export function unzipCommands(
  platform: NodeJS.Platform,
  zipPath: string,
  destDir: string,
): Array<{ cmd: string; args: string[] }> {
  const tarArgs = ["-xf", zipPath, "-C", destDir];
  return [
    ...(platform === "win32" ? [{ cmd: windowsProgram("tar.exe"), args: tarArgs }] : []),
    { cmd: "unzip", args: ["-o", "-q", zipPath, "-d", destDir] },
    { cmd: "tar", args: tarArgs },
  ];
}

/** Run one archiver. Resolves with null when it succeeded, else with the reason. */
function runArchiver(
  cmd: string,
  args: readonly string[],
  timeLeftMs: number,
  onStart: (stop: () => void) => void,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    onStart(() => void child.kill("SIGKILL"));
    let printed = "";
    child.stderr.on("data", (chunk: Buffer) => {
      if (printed.length < REASON_CHARS) printed += chunk.toString("utf8");
    });
    let timedOut = false;
    let stopWait: NodeJS.Timeout | undefined;
    const limit = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
      stopWait = setTimeout(expired, STOP_WAIT_MS);
    }, timeLeftMs);
    const expired = (): void => {
      clearTimeout(stopWait);
      child.stderr.destroy();
      reject(new UnpackTimeout());
    };
    child.once("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(limit);
      resolve(err.code === "ENOENT" ? "not installed" : err.message);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(limit);
      if (timedOut) return expired();
      if (code === 0) return resolve(null);
      // What it printed may still be on its way.
      const failed = (): void => {
        clearTimeout(rest);
        const said = printed.trim().split(/\r?\n/)[0]!.slice(0, REASON_CHARS);
        resolve(`${code === null ? `ended by ${signal}` : `exit code ${code}`}${said ? `: ${said}` : ""}`);
      };
      const rest = setTimeout(failed, 500);
      child.once("close", failed);
    });
  });
}

/**
 * Unpack `zipPath` into `destDir`, which is created. `destDir` is deleted if
 * the process ends meanwhile; when this throws, deleting it is the caller's.
 */
export async function unpackZip(zipPath: string, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  const deadline = Date.now() + limitMs;
  const reasons: string[] = [];
  let stop = (): void => {};
  deleteAtExit(destDir, () => stop());
  try {
    for (const { cmd, args } of unzipCommands(process.platform, zipPath, destDir)) {
      const reason = await runArchiver(cmd, args, Math.max(1, deadline - Date.now()), (s) => (stop = s));
      if (reason === null) return;
      log.info({ cmd, reason }, "unpack-zip: archiver failed");
      reasons.push(`${cmd}: ${reason}`);
    }
  } catch (err) {
    if (!(err instanceof UnpackTimeout)) throw err;
    throw new Error(
      `unpacking it took longer than ${limitMs / 1000} s and was stopped; the half-unpacked files were deleted. ` +
        "The disk may be full or very slow, or a virus scanner may be holding the files",
      { cause: err },
    );
  } finally {
    keepAtExit(destDir);
  }
  throw new Error(
    `could not unpack ${zipPath} (${reasons.join("; ")}). ` +
      "Install `unzip` if no archiver is there; otherwise check the free disk space",
  );
}

/** The folder one process unpacks into, next to the folder it installs. */
export function partialDir(installDir: string): string {
  return `${installDir}.partial-${process.pid}`;
}

/**
 * Delete the partial folders of processes that were killed while they
 * unpacked. Call it with the install lock held.
 */
export function removeAbandonedPartials(installDir: string): void {
  const parent = path.dirname(installDir);
  const prefix = `${path.basename(installDir)}.partial-`;
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const pid = name.slice(prefix.length);
    if (!/^\d+$/.test(pid) || (Number(pid) !== process.pid && pidInUse(Number(pid)))) continue;
    try {
      fs.rmSync(path.join(parent, name), { recursive: true, force: true });
    } catch (err) {
      log.warn({ name, err: err instanceof Error ? err.message : String(err) }, "unpack-zip: could not delete an abandoned folder");
    }
  }
}
