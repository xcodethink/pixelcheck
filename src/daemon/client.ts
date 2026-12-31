/**
 * How a command talks to the background program of its project (server.ts),
 * and starts it when there is none.
 *
 * A command is sent once. It is sent to another program only when the first
 * one said that it did not do it, or could not be reached at all: a click
 * is never repeated.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { withFileLock } from "../core/file-lock.js";
import { pixelcheckHome } from "../core/home-dir.js";
import { stillRunning } from "../core/process-identity.js";
import { getPackageVersion } from "../core/version.js";
import type { ToolContent, ToolResult } from "../mcp/result.js";
import { allDaemons, daemonFolder, makePrivateFolder, readState, removeState, type DaemonPlace, type DaemonState } from "./place.js";
import { readLine, settingsNow, type DaemonAnswer, type DaemonRequest, type RefusalCode } from "./protocol.js";

/** Something is wrong around the command: it was not done, and the page has nothing to do with it. */
export class DaemonError extends Error {
  constructor(
    readonly code: RefusalCode | "not_started" | "ended",
    message: string,
  ) {
    super(message);
    this.name = "DaemonError";
  }
}

/** How long a program gets to be ready. It takes about a second. */
const START_LIMIT_MS = 30_000;
/** How long a program gets to end when it is asked to, before it is killed. */
const STOP_LIMIT_MS = 5_000;

/** Ask the program. Null when nothing listens there any more, so nothing was asked. `signal` ends the wait for its answer. */
async function ask(state: DaemonState, what: Pick<DaemonRequest, "op" | "tool" | "args">, signal?: AbortSignal): Promise<DaemonAnswer | null> {
  const socket = net.connect({ path: state.socket, signal });
  try {
    const connected = await new Promise<boolean>((resolve, reject) => {
      socket.once("connect", () => resolve(true));
      socket.once("error", (err: NodeJS.ErrnoException) => (err.code === "ECONNREFUSED" || err.code === "ENOENT" ? resolve(false) : reject(err)));
    });
    if (!connected) return null;
    const request: DaemonRequest = { token: state.token, version: getPackageVersion(), settings: settingsNow(state.token), pid: process.pid, ...what };
    socket.write(`${JSON.stringify(request)}\n`);
    try {
      return JSON.parse(await readLine(socket)) as DaemonAnswer;
    } catch {
      throw new DaemonError("ended", "PixelCheck's background program ended during this command, so it is not known whether the command was done. Its pages are gone: open the page again and look.");
    }
  } finally {
    socket.destroy();
  }
}

/** Start the program for `place`, unless another command has just done so. */
async function start(place: DaemonPlace): Promise<void> {
  makePrivateFolder(daemonFolder());
  await withFileLock(
    place.lock,
    async () => {
      const there = readState(place.state);
      if (there && (await listens(there))) return;
      if (there) removeState(place, there);
      await launch(place);
    },
    { timeoutMs: START_LIMIT_MS + 5_000, staleAfterMs: START_LIMIT_MS + 5_000 },
  );
}

function listens({ socket: at }: DaemonState): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(at);
    socket.once("connect", () => resolve(true)).once("error", () => resolve(false));
    socket.once("connect", () => socket.destroy());
  });
}

async function launch(place: DaemonPlace): Promise<void> {
  // The program beside this file: server.js, or server.ts when run from the source.
  const own = fileURLToPath(import.meta.url);
  const program = path.join(path.dirname(own), `server${path.extname(own)}`);
  const output = fs.openSync(place.log, "w", 0o600);
  const home = process.env.PIXELCHECK_HOME ? { PIXELCHECK_HOME: path.resolve(pixelcheckHome()) } : {};
  const child = spawn(process.execPath, [...(own.endsWith(".ts") ? process.execArgv : []), program, place.root], {
    cwd: place.root,
    env: { ...process.env, ...home },
    // A group of its own: Ctrl+C in the terminal is meant for the command.
    detached: true,
    windowsHide: true,
    stdio: ["ignore", output, output, "ipc"],
  });
  fs.closeSync(output);
  try {
    await new Promise<void>((resolve, reject) => {
      const tooLong = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`it was not ready after ${START_LIMIT_MS / 1000} s`));
      }, START_LIMIT_MS);
      const settle = (done: () => void) => (): void => {
        clearTimeout(tooLong);
        done();
      };
      child.once("message", settle(resolve));
      child.once("error", (err) => settle(() => reject(err))());
      child.once("exit", (code, signal) => settle(() => reject(new Error(`it ended with ${signal ?? `code ${code}`}`)))());
    });
  } catch (err) {
    throw new DaemonError("not_started", `PixelCheck's background program, which keeps the browser between commands, could not be started: ${err instanceof Error ? err.message : String(err)}.${endOf(place.log)}`);
  }
  child.removeAllListeners();
  child.disconnect();
  child.unref();
}

function endOf(file: string): string {
  try {
    const lines = fs.readFileSync(file, "utf-8").trim().split("\n").slice(-8).join("\n");
    return lines ? `\nThe end of ${file}:\n${lines}` : "";
  } catch {
    return "";
  }
}

export interface Outcome {
  /** Null when there is no program, and none was to be started. */
  reply: ToolResult<ToolContent> | null;
  /** There had been a program, which ended without closing down, and its pages with it. */
  lost: boolean;
}

/** Call `tool` in the background program of `place`. With `start` it is started when there is none. */
export async function callDaemon(place: DaemonPlace, tool: string, args: Record<string, unknown>, opts: { start: boolean }): Promise<Outcome> {
  let lost = false;
  // A program that gives way to this command is replaced once; more only when others start and end programs at the same time.
  for (let i = 0; i < 5; i++) {
    const state = readState(place.state);
    const answer = state && (await ask(state, { op: "call", tool, args }));
    if (answer && "reply" in answer) return { reply: answer.reply, lost };
    if (answer && "refused" in answer) throw new DaemonError(answer.refused, answer.message);
    if (state && !answer) lost = true;
    if (!opts.start) return { reply: null, lost };
    await start(place);
  }
  throw new DaemonError("not_started", "PixelCheck's background program was replaced again and again by other commands. Run them one after another.");
}

/** What became of the programs, by the project they are of. */
/** The folders of the other projects a program runs for. */
export async function otherProjects({ key }: DaemonPlace): Promise<string[]> {
  const others = allDaemons().filter(({ place }) => place.key !== key);
  const running = await Promise.all(others.map(async ({ state }) => (await stillRunning(state)) !== "no"));
  return others.filter((_, i) => running[i]).map(({ place }) => place.root).sort();
}

export interface Stopped {
  closed: string[];
  /** One that did not answer and may still run: its process could not be looked up, so it was not ended. */
  unsure: string[];
}

/** End every program that was started with this data folder, and close their browsers. */
export async function stopDaemons(): Promise<Stopped> {
  const stopped: Stopped = { closed: [], unsure: [] };
  await Promise.all(
    allDaemons().map(async ({ place, state }) => {
      const until = Date.now() + STOP_LIMIT_MS;
      const silent = new AbortController();
      const tooLong = setTimeout(() => silent.abort(), STOP_LIMIT_MS);
      const answered = await ask(state, { op: "stop" }, silent.signal).then((answer) => answer !== null, () => false);
      clearTimeout(tooLong);
      let running = await stillRunning(state);
      if (silent.signal.aborted && running === "unknown") {
        stopped.unsure.push(place.root);
        return;
      }
      if (answered || running === "yes") stopped.closed.push(place.root);
      while (running === "yes" && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        running = await stillRunning(state);
      }
      // Its browsers end when it does.
      if (running === "yes") process.kill(state.pid, "SIGKILL");
      removeState(place, state);
    }),
  );
  return stopped;
}
