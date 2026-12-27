/**
 * Ending a test run on Linux, where the processes are read from /proc: all
 * that the run started is ended, also what has left its process group, and
 * nothing else is. The processes and signals here are made up.
 */
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { endRun } from "../../src/core/test-runner/process-tree.js";

interface Row { command: string; state: string; parent: number; group: number }

let running: Map<number, Row>;
let signals: Array<[number, string]>;
/** What a process does when it is sent a signal. */
let onSignal: (pid: number, name: string) => void;

beforeEach(() => {
  running = new Map();
  signals = [];
  onSignal = (pid, name) => void (name === "SIGKILL" && running.delete(pid));
  vi.stubGlobal(
    "process",
    new Proxy(process, {
      get(target, key) {
        if (key === "platform") return "linux";
        if (key === "kill") {
          return (pid: number, name: string) => {
            if (!running.has(pid)) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
            signals.push([pid, name]);
            onSignal(pid, name);
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  );
  const { readFile } = fs.promises;
  vi.spyOn(fs.promises, "readdir").mockImplementation((async () => ["self", "meminfo", ...[...running.keys()].map(String), "999"]) as never);
  vi.spyOn(fs.promises, "readFile").mockImplementation((async (file: string, ...rest: never[]) => {
    const pid = /^\/proc\/(\d+)\/stat$/.exec(String(file))?.[1];
    if (pid === undefined) return readFile(file, ...rest);
    const row = running.get(Number(pid));
    // 999 ended between the listing and the reading.
    if (!row) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    return `${pid} (${row.command}) ${row.state} ${row.parent} ${row.group} 1 0 -1`;
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const runner = (pid: number | undefined, exitCode: () => number | null = () => null): ChildProcess =>
  ({ pid, signalCode: null, get exitCode() { return exitCode(); } }) as unknown as ChildProcess;

it("ends the runner, its workers and a browser in a group of its own, and nothing else", async () => {
  running.set(50, { command: "node", state: "S", parent: 1, group: 50 });
  running.set(51, { command: "worker (1) of 2", state: "S", parent: 50, group: 50 });
  running.set(52, { command: "chrome) S 1 7", state: "R", parent: 51, group: 52 });
  running.set(53, { command: "chrome", state: "S", parent: 52, group: 52 });
  running.set(54, { command: "gone", state: "Z", parent: 51, group: 50 });
  running.set(7, { command: "someone else's", state: "S", parent: 1, group: 7 });

  await endRun(runner(50), 1);
  expect([...running.keys()].sort((a, b) => a - b)).toEqual([7, 54]);
  expect(signals.filter(([pid]) => pid === 7 || pid === 54)).toEqual([]);
  expect(signals[0]).toEqual([50, "SIGINT"]);
});

it("kills nothing when the runner stops by itself in time, with all it started", async () => {
  running.set(50, { command: "node", state: "S", parent: 1, group: 50 });
  running.set(51, { command: "node", state: "S", parent: 50, group: 50 });
  onSignal = () => running.clear();
  await endRun(runner(50, () => (running.size === 0 ? 0 : null)), 5_000);
  expect(signals).toEqual([[50, "SIGINT"]]);
});

it("does nothing for a runner that never started", async () => {
  await endRun(runner(undefined), 1);
  expect(signals).toEqual([]);
});
