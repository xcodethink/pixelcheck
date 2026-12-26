/** Which processes a test started, and which of them are left. macOS and Linux: Windows has no `ps`. */
import { execFileSync, spawnSync } from "node:child_process";

/** The pids of every process under `root`, itself included. */
export function processesUnder(root: number): number[] {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
  const under = new Set([root]);
  for (let before = 0; before !== under.size; ) {
    before = under.size;
    for (const [pid, parent] of rows) if (under.has(parent)) under.add(pid);
  }
  return [...under];
}

/** Those of `pids` that still run; one that has ended and waits to be collected does not count. */
export function running(pids: number[]): number[] {
  const { stdout } = spawnSync("ps", ["-o", "pid=,stat=", "-p", pids.join(",")], { encoding: "utf8" });
  return stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, state]) => pid && !state!.startsWith("Z"))
    .map(([pid]) => Number(pid));
}
