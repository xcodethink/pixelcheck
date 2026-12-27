/**
 * Whose browser it is: the terminal, or the app, that a command was given in.
 *
 * A command ends at once and its browser stays, so the browser has to go
 * when what the command belongs to does: the terminal window is closed, or
 * the editor whose assistant ran the command is quit. That is found by going
 * up from the command through the processes that started it:
 *
 * - The outermost shell a person can type in, when there is one: it ends
 *   with its terminal window. Shells that only run one command or a script
 *   (`sh -c`, `bash test.sh`) end with it, and some assistants start one,
 *   with a terminal of its own, for every command.
 * - Otherwise the outermost program that is not part of the system: the
 *   editor, or the assistant's app.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";

import { identityOf, type ProcessIdentity } from "../core/process-identity.js";
import { windowsProgram } from "../core/windows-program.js";

const execFileAsync = promisify(execFile);

export interface ProcessRow {
  parent: number;
  /** The command line, separated by spaces. */
  args: string;
}

export type ProcessTable = ReadonlyMap<number, ProcessRow>;

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "csh", "tcsh", "fish", "nu", "elvish", "xonsh"]);
/** What a system starts everything else from. Its end is the end of the user's whole session. */
const OF_THE_SYSTEM = /^(?:systemd|launchd|init|tini|dumb-init|docker-init|explorer|services|svchost|wininit|winlogon|userinit|sshd:?)$/;

/** The program's name, and its arguments. On Windows a path with spaces is in quotes. */
function words(args: string): [string, ...string[]] {
  const [program = "", ...rest] = (args.match(/"[^"]*"|\S+/g) ?? []).map((word) => word.replace(/^"(.*)"$/, "$1"));
  // A login shell has a dash before its name.
  const name = program.replace(/^.*[\\/]/, "").replace(/^-/, "").replace(/\.exe$/i, "");
  return [name.toLowerCase(), ...rest];
}

/**
 * Whether this is a shell that waits for commands, rather than one that runs
 * the command or the script it was given. Editors start the shell of their
 * terminal with a file to read first, which is not a script to run.
 */
export function isInteractiveShell(args: string): boolean {
  const [name, ...rest] = words(args);
  if (name === "cmd") return !rest.some((word) => /^\/[cr]/i.test(word));
  if (name === "powershell" || name === "pwsh") {
    return rest.some((word) => /^-noexit$/i.test(word)) || !rest.some((word) => /^-(?:c|f|e(?:c|n|$))/i.test(word));
  }
  if (!SHELLS.has(name)) return false;
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i]!;
    if (name === "fish" && /^(?:-C|--init-command)/.test(word)) return true;
    if (word === "--init-file" || word === "--rcfile") i++;
    else if (/^-[a-z]*c|^--command|^[^-+]/i.test(word)) return false;
  }
  return true;
}

/** The process whose end is the end of what `pid` belongs to; null when it cannot be told. */
export function ownerIn(table: ProcessTable, pid: number): number | null {
  const above: number[] = [];
  for (let at = table.get(pid)?.parent; at !== undefined && at > 1 && !above.includes(at); at = table.get(at)?.parent) {
    const row = table.get(at);
    if (!row || OF_THE_SYSTEM.test(words(row.args)[0])) break;
    above.push(at);
  }
  above.reverse();
  return above.find((at) => isInteractiveShell(table.get(at)!.args)) ?? above[0] ?? null;
}

async function linuxTable(): Promise<ProcessTable> {
  const rows = new Map<number, ProcessRow>();
  for (const name of await fs.promises.readdir("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = await fs.promises.readFile(`/proc/${name}/stat`, "utf-8");
      const args = (await fs.promises.readFile(`/proc/${name}/cmdline`, "utf-8")).split("\0").join(" ").trim();
      const program = stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      rows.set(Number(name), { parent: Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]), args: args || program });
    } catch {
      // It has ended since the folder was read.
    }
  }
  return rows;
}

const WINDOWS_TABLE =
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8;Get-CimInstance Win32_Process|ForEach-Object{\"$($_.ProcessId) $($_.ParentProcessId) $(if($_.CommandLine){$_.CommandLine}else{$_.Name})\"}";

/** Every process of the machine. Null where they cannot be listed. */
export async function processTable(): Promise<ProcessTable | null> {
  try {
    if (process.platform === "linux") return await linuxTable();
    const { stdout } =
      process.platform === "win32"
        ? await execFileAsync(
            windowsProgram("WindowsPowerShell", "v1.0", "powershell.exe"),
            ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TABLE],
            { windowsHide: true, timeout: 15_000, maxBuffer: 32 * 1024 * 1024 },
          )
        : await execFileAsync("ps", ["-A", "-ww", "-o", "pid=,ppid=,args="], { maxBuffer: 32 * 1024 * 1024 });
    const rows = [...stdout.matchAll(/^\s*(\d+)\s+(\d+)\s+(.*?)\s*$/gm)];
    return new Map(rows.map(([, pid, parent, args]) => [Number(pid), { parent: Number(parent), args: args! }]));
  } catch {
    return null;
  }
}

/** The owner of the command that runs as `pid`, which must still be running. */
export async function ownerOf(pid: number): Promise<ProcessIdentity | null> {
  const table = await processTable();
  const owner = table && ownerIn(table, pid);
  if (!owner) return null;
  // Only Linux needs the start to tell whether a process is there, and reads it without starting a program.
  return process.platform === "linux" ? identityOf(owner) : { pid: owner, start: null };
}
