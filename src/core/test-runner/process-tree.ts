/**
 * End a test run: the runner, its workers, their browsers and the web server
 * the tests started.
 *
 * Killing the runner's process group is not enough, because Playwright gives
 * every browser and web server a group of its own. So the runner is first
 * asked to stop, as Ctrl-C does, which lets it close them itself. What it
 * started is recorded meanwhile, and whatever is left after
 * {@link STOP_GRACE_MS} is killed.
 */
import { execFile, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";

import { getLogger } from "../logger.js";
import { killTree } from "../process-identity.js";

const execFileAsync = promisify(execFile);
const log = getLogger("test-runner");

/** How long the runner gets to stop by itself. */
export const STOP_GRACE_MS = 1_500;
/** How often its processes are listed meanwhile. */
const LIST_EVERY_MS = 100;

interface ProcessRow {
  pid: number;
  parent: number;
  group: number;
}

/** Every running process. macOS and Linux; a slim Linux container has no `ps`, so there it is read from /proc. */
async function processTable(): Promise<ProcessRow[]> {
  if (process.platform === "linux") {
    const rows: ProcessRow[] = [];
    for (const name of await fs.promises.readdir("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const stat = await fs.promises.readFile(`/proc/${name}/stat`, "utf8").catch(() => "");
      // The command, in brackets, may hold spaces; the state, the parent and the group follow it.
      const [state, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (state && state !== "Z") rows.push({ pid: Number(name), parent: Number(parent), group: Number(group) });
    }
    return rows;
  }
  const { stdout } = await execFileAsync("ps", ["-A", "-o", "pid=,ppid=,pgid=,stat="], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.split("\n").flatMap((line) => {
    const [pid, parent, group, state] = line.trim().split(/\s+/);
    // A process that has ended and is only waiting to be collected is not running.
    return state && !state.startsWith("Z") ? [{ pid: Number(pid), parent: Number(parent), group: Number(group) }] : [];
  });
}

/** Add to `groups` the group of every process under `root`. */
function addGroupsUnder(root: number, rows: ProcessRow[], groups: Set<number>): void {
  const under = new Set([root]);
  for (let before = 0; before !== under.size; ) {
    before = under.size;
    for (const row of rows) if (under.has(row.parent)) under.add(row.pid);
  }
  for (const row of rows) if (under.has(row.pid)) groups.add(row.group);
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // It has ended.
  }
}

/**
 * Stop the run `runner` leads and return when none of its processes is left.
 * The runner must have been started `detached`, so that its group is its own.
 */
export async function endRun(runner: ChildProcess, graceMs: number = STOP_GRACE_MS): Promise<void> {
  const { pid } = runner;
  if (pid === undefined) return;
  const ended = (): boolean => runner.exitCode !== null || runner.signalCode !== null;
  if (process.platform === "win32") {
    if (!ended()) await killTree(pid).catch((err: unknown) => log.debug({ err: String(err) }, "could not end the test run"));
    return;
  }

  const groups = new Set([pid]);
  let rows = await processTable();
  addGroupsUnder(pid, rows, groups);
  signal(pid, "SIGINT");
  const giveUpAt = performance.now() + graceMs;
  while (!ended() && performance.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, LIST_EVERY_MS));
    rows = await processTable();
    addGroupsUnder(pid, rows, groups);
  }
  // Twice: a process can start another between the listing and its end.
  for (let round = 0; round < 2; round++) {
    const left = (await processTable()).filter((row) => groups.has(row.group) && row.pid !== process.pid);
    if (left.length === 0) return;
    for (const row of left) signal(row.pid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
