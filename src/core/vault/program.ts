/**
 * Runs the programs that keep passwords: the system's own, and `op`.
 *
 * A password goes to one of them on its standard input and comes from it on
 * its output, and nowhere else. Other programs of the same user can read the
 * arguments of a running one and its environment, so neither ever has one.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { CallCancelledError, callSignal } from "../call-scope.js";
import { withoutKnownSecrets } from "../known-secrets.js";
import { PRIVATE_ENV_KEYS } from "../private-env.js";
import { VaultError } from "./errors.js";

export interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface RunLimits {
  /** Written to the program, which then finds the end of its input. */
  input?: string;
  /** It may be waiting for the user to unlock something. */
  limitMs: number;
}

/** No answer of these programs is longer, but for a page of help. */
const OUTPUT_MAX = 256 * 1024;

/** Run `file` to its end. Throws a {@link VaultError} when it cannot be started or does not end in time; `what` is its name for a person. */
export async function runProgram(what: string, file: string, args: readonly string[], { input, limitMs }: RunLimits): Promise<Ran> {
  const signal = callSignal();
  if (signal?.aborted) throw new CallCancelledError(signal.reason);
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !PRIVATE_ENV_KEYS.has(name.toUpperCase())));
    const child = spawn(file, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    const stop = (why: Error): void => {
      child.kill("SIGKILL");
      settle(() => reject(why));
    };
    const timer = setTimeout(
      () => stop(new VaultError(`${what} did not answer within ${Math.max(1, Math.round(limitMs / 1000))} s. It may be waiting for your user to unlock it or to allow the access.`)),
      limitMs,
    );
    const onAbort = (): void => stop(new CallCancelledError(signal!.reason));
    const settle = (then: () => void): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      then();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const keep = (list: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > OUTPUT_MAX) stop(new VaultError(`${what} gave an answer that is too long to be a password.`));
      else list.push(chunk);
    };
    child.stdout.on("data", keep(out));
    child.stderr.on("data", keep(err));
    child.on("error", (cause) => settle(() => reject(new VaultError(`${what} could not be started: ${(cause as NodeJS.ErrnoException).code ?? cause.message}.`))));
    child.on("close", (code) => settle(() => resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") })));
    // It may end without reading its input.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input ?? "");
  });
}

/**
 * The full path of a program on PATH. Undefined when there is none.
 *
 * The folders `npx` and package scripts put there are passed over: a
 * project could bring a program of the same name.
 */
export function findProgram(name: string): string | undefined {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  for (const folder of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(folder) || folder.split(/[\\/]/).includes("node_modules")) continue;
    const full = path.join(folder, file);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      if (fs.statSync(full).isFile()) return full;
    } catch {
      // Not in this folder.
    }
  }
  return undefined;
}

/** What a program said when it failed, on one line. */
export function complaintOf({ stderr, code }: Ran): string {
  const line = stderr
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  return line === undefined ? `it ended with code ${code}` : withoutKnownSecrets(line).slice(0, 200);
}
