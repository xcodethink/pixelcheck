/**
 * The project PixelCheck works in: the folder it was started in. What it
 * hands to a page comes from there, and what it writes into a project goes
 * there, never to the home folder or to one that holds it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Whether `file` is in `folder`, by their names alone. A folder is not in itself. */
export function isInside(folder: string, file: string): boolean {
  const from = path.relative(folder, file);
  return from !== "" && from !== ".." && !from.startsWith(`..${path.sep}`) && !path.isAbsolute(from);
}

/** Where `p` really is, links followed; `p` in full when it is not there. */
export function realOrGiven(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** `folder`, links followed; undefined when it is no project but the home folder, one above it, or the root. */
export function projectFolder(folder: string = process.cwd()): string | undefined {
  const real = realOrGiven(folder);
  const home = realOrGiven(os.homedir());
  return real !== home && !isInside(real, home) && real !== path.parse(real).root ? real : undefined;
}
