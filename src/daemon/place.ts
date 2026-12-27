/**
 * Where a project's background program keeps its files, and how a command
 * finds it.
 *
 * There is one program for each project folder and PixelCheck data folder:
 * it works in the project's folder with the project's settings, as an MCP
 * server does. Its state file, in `daemon/` in the data folder, says which
 * process it is, where it listens, and the token a command has to show.
 *
 * It listens on a local socket (on Windows a named pipe), never on a network
 * port, so no web page can reach it. The folder is readable by its owner
 * only. On Windows, where the folder does not protect the pipe, its name is
 * random and the token keeps other users out.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { pixelcheckHome } from "../core/home-dir.js";
import type { ProcessIdentity } from "../core/process-identity.js";

export interface DaemonPlace {
  /** The project's folder, in which the program works. */
  root: string;
  state: string;
  lock: string;
  log: string;
  key: string;
}

export interface DaemonState extends ProcessIdentity {
  version: string;
  socket: string;
  token: string;
  root: string;
}

/** The longest path a socket can have: 104 bytes on macOS with the final zero, 108 on Linux. */
const SOCKET_PATH_MAX = 103;

/**
 * The folder of the project `from` is in: the nearest one above that is a
 * git checkout, else the nearest with a package.json, else `from`. So a
 * command given in a subfolder finds the browser opened in the folder above.
 */
export function projectRoot(from: string = process.cwd()): string {
  const start = fs.realpathSync(from);
  for (const mark of [".git", "package.json"]) {
    for (let dir = start; ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, mark))) return dir;
      if (path.dirname(dir) === dir) break;
    }
  }
  return start;
}

export function daemonFolder(): string {
  return path.join(pixelcheckHome(), "daemon");
}

function placeOf(root: string, key: string): DaemonPlace {
  const file = (ending: string): string => path.join(daemonFolder(), `${key}.${ending}`);
  return { root, key, state: file("json"), lock: file("lock"), log: file("log") };
}

export function daemonPlace(root: string = projectRoot()): DaemonPlace {
  return placeOf(root, createHash("sha256").update(root).digest("hex").slice(0, 12));
}

/** Where every program that was started with this data folder has its files. */
export function allDaemons(): Array<{ place: DaemonPlace; state: DaemonState }> {
  let names: string[];
  try {
    names = fs.readdirSync(daemonFolder());
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const key = /^([0-9a-f]{12})\.json$/.exec(name)?.[1];
    const state = key && readState(path.join(daemonFolder(), name));
    return state ? [{ place: placeOf(state.root, key), state }] : [];
  });
}

/** What the state file says; null when there is none, or none that can be used. */
export function readState(file: string): DaemonState | null {
  try {
    const { pid, start, version, socket, token, root } = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<DaemonState>;
    const strings = [version, socket, token, root];
    if (!Number.isInteger(pid) || strings.some((s) => typeof s !== "string" || s === "")) return null;
    return { pid, start: typeof start === "string" ? start : null, version, socket, token, root } as DaemonState;
  } catch {
    return null;
  }
}

export function writeState(file: string, state: DaemonState): void {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}

/**
 * Make `dir` a folder only this user can open. Throws when it is there
 * already and is another user's, or a link: then what is put in it is not
 * under this user's control.
 */
export function makePrivateFolder(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const found = fs.lstatSync(dir);
  if (!found.isDirectory() || found.uid !== process.getuid!()) {
    throw new Error(`${dir} is not a folder of this user, so PixelCheck does not use it. Move it away and try again.`);
  }
  if ((found.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** Where a program that starts now listens. No two starts have the same place, so none finds an old one's socket in its way. */
export function newSocket(place: DaemonPlace): string {
  const name = `${place.key}-${randomBytes(process.platform === "win32" ? 16 : 4).toString("hex")}`;
  if (process.platform === "win32") return `\\\\.\\pipe\\pixelcheck-${name}`;
  const beside = path.join(daemonFolder(), `${name}.sock`);
  if (Buffer.byteLength(beside) <= SOCKET_PATH_MAX) return beside;
  // The data folder's path is too long for one.
  const own = `pixelcheck-${process.getuid!()}`;
  const dirs = [path.join(os.tmpdir(), own), path.join("/tmp", own)];
  const dir = dirs.find((d) => Buffer.byteLength(path.join(d, `${name}.sock`)) <= SOCKET_PATH_MAX)!;
  makePrivateFolder(dir);
  return path.join(dir, `${name}.sock`);
}

/** Remove what a program left: its state file, if that is still `state`'s, and its socket. Never throws. */
export function removeState(place: DaemonPlace, state: DaemonState): void {
  try {
    if (readState(place.state)?.token === state.token) fs.rmSync(place.state, { force: true });
    if (process.platform !== "win32") fs.rmSync(state.socket, { force: true });
  } catch {
    // What is left is replaced by the next start.
  }
}
