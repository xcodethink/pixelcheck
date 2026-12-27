/**
 * What a command and the background program say to each other: one line of
 * JSON each way, on a connection of its own. A command that is stopped
 * closes the connection, and the program then cancels its call.
 *
 * The program of one version has to understand the commands of another well
 * enough to give way to them, so `token`, `version`, `settings` and `op`
 * and the answers `leaving` and `refused` keep their meaning.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Socket } from "node:net";

import type { ToolContent, ToolResult } from "../mcp/result.js";

export interface DaemonRequest {
  token: string;
  /** The version of the command. */
  version: string;
  /** What `settingsNow` returned for the command. */
  settings: Record<string, string>;
  op: "call" | "stop";
  /** The command's own process, which shows the terminal it belongs to. */
  pid: number;
  tool?: string;
  args?: Record<string, unknown>;
}

export type RefusalCode = "version_mismatch" | "settings_changed" | "bad_request";

export type DaemonAnswer =
  | { reply: ToolResult<ToolContent> }
  /** The program has not done what was asked, and is ending: start another. */
  | { leaving: true }
  | { stopped: true }
  | { refused: RefusalCode; message: string };

/** Longer than any call: `act` takes 100 steps, and the answers of a mocked network are given in the call. */
export const LINE_MAX_BYTES = 32 * 1024 * 1024;

/** The first line that arrives on `socket`. Rejects when the other side closes it before. */
export function readLine(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    const done = (settle: () => void): void => {
      socket.off("data", onData).off("end", onEnd).off("error", onError).off("close", onEnd);
      settle();
    };
    const onEnd = (): void => done(() => reject(new Error("the connection was closed")));
    const onError = (err: Error): void => done(() => reject(err));
    const onData = (chunk: Buffer): void => {
      const end = chunk.indexOf(10);
      parts.push(end === -1 ? chunk : chunk.subarray(0, end));
      size += chunk.length;
      if (end !== -1) done(() => resolve(Buffer.concat(parts).toString("utf-8")));
      else if (size > LINE_MAX_BYTES) done(() => reject(new Error("the message is too long")));
    };
    socket.on("data", onData).on("end", onEnd).on("error", onError).on("close", onEnd);
  });
}

export function sameToken(a: unknown, b: string): boolean {
  if (typeof a !== "string") return false;
  const [x, y] = [a, b].map((s) => createHash("sha256").update(s).digest());
  return timingSafeEqual(x!, y!);
}

/** The settings PixelCheck and its browser read. */
const SETTING = /^(?:PIXELCHECK_|AUDIT_|ANTHROPIC_|PLAYWRIGHT_|(?:HTTPS?|ALL|NO)_PROXY$|NODE_EXTRA_CA_CERTS$)/i;
/** These say which session, and which program, a command means. */
const OF_THE_COMMAND = new Set(["PIXELCHECK_SESSION", "PIXELCHECK_HOME", "AUDIT_HOME"]);

/**
 * The settings in the environment, by name, each as a hash with `token` in
 * it: enough to see that one has changed, and nothing to be learned from.
 */
export function settingsNow(token: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const names = Object.keys(env).filter((name) => SETTING.test(name) && !OF_THE_COMMAND.has(name) && env[name]);
  return Object.fromEntries(names.sort().map((name) => [name, createHash("sha256").update(`${token}\0${env[name]}`).digest("hex").slice(0, 16)]));
}

/** The names of the settings that are not the same in both. */
export function changedSettings(ours: Record<string, string>, theirs: Record<string, string>): string[] {
  return [...new Set([...Object.keys(ours), ...Object.keys(theirs)])].filter((name) => ours[name] !== theirs[name]).sort();
}
