/**
 * Which process wrote a record, in a form another process can check later.
 *
 * Folders and files left behind by a process that was killed are cleaned up
 * by the next one, which must be sure the owner is gone. A pid does not say
 * so: the system reuses the numbers. An identity is the pid and when the
 * process started, so a new process under an old number is not taken for
 * the old one. When it cannot be told, the answer is "unknown", and nothing
 * is cleaned up on an unknown.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";

import { windowsProgram } from "./windows-program.js";

const execFileAsync = promisify(execFile);

export interface ProcessIdentity {
  pid: number;
  /**
   * When the process started, comparable only by {@link stillRunning}; null
   * where it cannot be read.
   *
   * Linux: `linux/<boot id>/<pid namespace>/<clock ticks since boot>`. The
   * boot tells a restarted machine apart, the namespace another container
   * that shares the folder and has its own pid numbers.
   * macOS, Windows and the rest: `epoch/<milliseconds>`.
   */
  start: string | null;
}

/**
 * `ps` prints whole seconds, and Node reads its own start a moment after the
 * system does: on Windows after a virus scanner has looked at the program.
 */
const START_TOLERANCE_MS = process.platform === "win32" ? 10_000 : 3_000;

/** PowerShell takes about a second to start, and more on a busy machine. */
const WINDOWS_COMMAND_LIMIT_MS = 15_000;

async function windowsStart(pid: number): Promise<string | null> {
  const { stdout } = await execFileAsync(
    windowsProgram("WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `[long](((Get-Process -Id ${pid}).StartTime.ToUniversalTime() - [datetime]'1970-01-01').TotalMilliseconds)`,
    ],
    { windowsHide: true, timeout: WINDOWS_COMMAND_LIMIT_MS },
  );
  return /^\d+$/.test(stdout.trim()) ? `epoch/${stdout.trim()}` : null;
}

/** Fields of `/proc/<pid>/stat` after the command, which is in brackets and may hold spaces. */
function linuxFields(pid: number | "self"): string[] {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
  return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
}

function linuxStartTicks(pid: number | "self"): string | null {
  const ticks = linuxFields(pid)[19];
  return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : null;
}

/**
 * Whether the process has ended and only its number is left, until its
 * parent asks how it ended. In a container whose first process never asks,
 * that is for good.
 */
function linuxEnded(pid: number): boolean {
  try {
    return /^[ZXx]$/.test(linuxFields(pid)[0]!);
  } catch {
    return false;
  }
}

let linuxPlace: string | null | undefined;

/** This machine's boot and this process's pid namespace. */
function ownLinuxPlace(): string | null {
  if (linuxPlace !== undefined) return linuxPlace;
  try {
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
    const namespace = fs.readlinkSync("/proc/self/ns/pid").replace(/\D/g, "");
    linuxPlace = boot && namespace ? `linux/${boot}/${namespace}` : null;
  } catch {
    linuxPlace = null;
  }
  return linuxPlace;
}

function linuxStart(pid: number | "self"): string | null {
  const place = ownLinuxPlace();
  if (!place) return null;
  try {
    const ticks = linuxStartTicks(pid);
    return ticks ? `${place}/${ticks}` : null;
  } catch {
    return null;
  }
}

let own: ProcessIdentity | undefined;

/** The identity of this process. Starts nothing, so it can be written at once. */
export function ownIdentity(): ProcessIdentity {
  if (!own) {
    const start = process.platform === "linux" ? linuxStart("self") : `epoch/${Math.round(performance.timeOrigin)}`;
    own = { pid: process.pid, start };
  }
  return { ...own };
}

/** The identity of a running process; `start` is null when it cannot be read. */
export async function identityOf(pid: number): Promise<ProcessIdentity> {
  if (process.platform === "linux") return { pid, start: linuxStart(pid) };
  if (!Number.isInteger(pid) || pid <= 0) return { pid, start: null };
  try {
    if (process.platform === "win32") return { pid, start: await windowsStart(pid) };
    // The date is printed in the user's language and time zone unless told otherwise.
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    const at = Date.parse(`${stdout.trim()} UTC`);
    return { pid, start: Number.isFinite(at) ? `epoch/${at}` : null };
  } catch {
    return { pid, start: null };
  }
}

/** Whether any process has this pid now. */
export function pidInUse(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: it exists and belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether two starts are of one process; null when that cannot be told. */
function sameStart(recorded: string, current: string): boolean | null {
  const a = recorded.split("/");
  const b = current.split("/");
  if (a[0] !== b[0] || a.length !== b.length) return null;
  if (a[0] === "linux") return a[3] === b[3];
  if (a[0] !== "epoch") return null;
  const apart = Math.abs(Number(a[1]) - Number(b[1]));
  return Number.isFinite(apart) ? apart <= START_TOLERANCE_MS : null;
}

/**
 * What can be told about a process without starting a program: it is gone,
 * its pid is in use (by itself, unless the number was given out again, which
 * only Linux tells here), or nothing, because the record is from another
 * container or names no process.
 */
export function quickState(identity: ProcessIdentity): "gone" | "in use" | "unknown" {
  const { pid, start } = identity;
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  if (process.platform === "linux") {
    // Without the boot and the namespace the pid may be another container's.
    const [, boot, namespace] = start?.split("/") ?? [];
    const [, ownBoot, ownNamespace] = ownLinuxPlace()?.split("/") ?? [];
    if (!boot || !namespace || !ownBoot) return "unknown";
    if (boot !== ownBoot) return "gone";
    if (namespace !== ownNamespace) return "unknown";
  }
  if (!pidInUse(pid) || (process.platform === "linux" && linuxEnded(pid))) return "gone";
  // Linux tells when it started without a program being run.
  const current = process.platform === "linux" ? linuxStart(pid) : null;
  return current !== null && start !== null && sameStart(start, current) === false ? "gone" : "in use";
}

/**
 * Whether the process with this identity is still running. "unknown" when
 * the pid is in use and it cannot be told by whom, or when the record is
 * from another container.
 */
export async function stillRunning(identity: ProcessIdentity): Promise<"yes" | "no" | "unknown"> {
  const { pid, start } = identity;
  const quick = quickState(identity);
  if (quick !== "in use") return quick === "gone" ? "no" : "unknown";
  if (start === null) return "unknown";
  const current = pid === process.pid ? ownIdentity() : await identityOf(pid);
  if (current.start === null) return "unknown";
  const same = sameStart(start, current.start);
  return same === null ? "unknown" : same ? "yes" : "no";
}

/**
 * End a process and those it started, at once. The caller must be certain
 * that the pid still belongs to the process it means. On macOS and Linux
 * the process has to lead its own group, as a browser started by Playwright
 * does. Throws when it cannot be ended; the code is ESRCH when it is gone.
 */
export async function killTree(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    process.kill(-pid, "SIGKILL");
    return;
  }
  if (!pidInUse(pid)) throw Object.assign(new Error(`no process ${pid}`), { code: "ESRCH" });
  await execFileAsync(windowsProgram("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
    windowsHide: true,
    timeout: WINDOWS_COMMAND_LIMIT_MS,
  });
}

/**
 * The variable that holds the switches PixelCheck names a browser's process
 * by, for one that does not start with a switch it does not know: WebKit on
 * Linux.
 */
export const PROCESS_MARKS = "PIXELCHECK_PROCESS_MARKS";

/** Those of a running process on Linux; empty for one that has none, or is someone else's. */
export async function processMarks(pid: number | string): Promise<string> {
  const environment = await fs.promises.readFile(`/proc/${pid}/environ`, "utf-8").catch(() => "");
  const own = environment.split("\0").find((variable) => variable.startsWith(`${PROCESS_MARKS}=`));
  return own?.slice(PROCESS_MARKS.length + 1) ?? "";
}

/**
 * The processes that lead a process group, with the words of their command
 * lines and their marks. Not for Windows, which has no groups.
 */
export async function groupLeaders(): Promise<Array<{ pid: number; words: string[] }>> {
  if (process.platform !== "linux") {
    const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,pgid=,args="], { maxBuffer: 32 * 1024 * 1024 });
    const rows = [...stdout.matchAll(/^\s*(\d+)\s+(\d+)\s+(.*)$/gm)];
    return rows.filter(([, pid, group]) => pid === group).map(([, pid, , args]) => ({ pid: Number(pid), words: args!.split(/\s+/) }));
  }
  // Read from /proc: a slim container has no `ps`.
  const leaders: Array<{ pid: number; words: string[] }> = [];
  for (const name of await fs.promises.readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    const read = (file: string): Promise<string> => fs.promises.readFile(`/proc/${name}/${file}`, "utf-8").catch(() => "");
    const stat = await read("stat");
    // The command, in brackets, may hold spaces; the state, the parent and the group follow it.
    if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2] !== name) continue;
    leaders.push({ pid: Number(name), words: `${await read("cmdline")} ${await processMarks(name)}`.split(/[\0\s]+/) });
  }
  return leaders;
}

/** The command lines of all running processes with their marks, or null where they cannot be listed. */
export async function commandLines(): Promise<string[] | null> {
  if (process.platform === "win32") return null;
  try {
    if (process.platform === "linux") {
      // Read from /proc: a slim container has no `ps`.
      const lines: string[] = [];
      for (const name of await fs.promises.readdir("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const raw = await fs.promises.readFile(`/proc/${name}/cmdline`, "utf-8").catch(() => "");
        if (raw) lines.push(`${raw.split("\0").join(" ").trim()} ${await processMarks(name)}`.trim());
      }
      return lines;
    }
    const { stdout } = await execFileAsync("ps", ["-A", "-ww", "-o", "args="], { maxBuffer: 32 * 1024 * 1024 });
    return stdout.split("\n");
  } catch {
    return null;
  }
}
