/** Which processes a test started, and which of them are left. */
import { execFileSync, spawnSync } from "node:child_process";

import { pidInUse } from "../../src/core/process-identity.js";

const WINDOWS = process.platform === "win32";

/** Pid, parent and, on Windows, when it started. */
const table = (): string =>
  WINDOWS
    ? execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", 'Get-CimInstance Win32_Process|%{"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks)"}'], {
        encoding: "utf8",
      })
    : execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });

/** The pids of every process under `root`, itself included. */
export function processesUnder(root: number): number[] {
  const rows = table()
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number, number?]);
  const since = new Map(rows.map(([pid, , start]) => [pid, start ?? 0]));
  const under = new Set([root]);
  for (let before = 0; before !== under.size; ) {
    before = under.size;
    // Windows keeps the number of a parent that ended, which another process can have by now.
    for (const [pid, parent, start = 0] of rows) if (under.has(parent) && since.get(parent)! <= start) under.add(pid);
  }
  return [...under];
}

/** Those of `pids` that still run; one that has ended and waits to be collected does not count. */
export function running(pids: number[]): number[] {
  if (WINDOWS) return pids.filter(pidInUse);
  const { stdout } = spawnSync("ps", ["-o", "pid=,stat=", "-p", pids.join(",")], { encoding: "utf8" });
  return stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, state]) => pid && !state!.startsWith("Z"))
    .map(([pid]) => Number(pid));
}
