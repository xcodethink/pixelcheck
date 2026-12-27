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

/** What is at `p` itself, a link not followed; undefined for nothing, also below a file. */
export function entryAt(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

/** The part of `p` that is there already, and the names after it. */
function partThere(p: string): { there: string; missing: string[] } {
  const missing: string[] = [];
  let there = p;
  while (!entryAt(there) && path.dirname(there) !== there) {
    missing.unshift(path.basename(there));
    there = path.dirname(there);
  }
  return { there, missing };
}

/** Folders of a project whose content is not the project's own. */
const NOT_ITS_OWN = new Set([".git", "node_modules"]);

/**
 * Why nothing new may be written at `full`, a path in full; undefined when it
 * may. It counts where it will be once it is written: links in the part that
 * is there are followed.
 */
export function refusedPlace(project: string, full: string): { why: "outside" | "not_its_own" } | { why: "below_a_file"; file: string } | undefined {
  if (!isInside(project, full)) return { why: "outside" };
  if (path.relative(project, full).split(path.sep).some((part) => NOT_ITS_OWN.has(part.toLowerCase()))) return { why: "not_its_own" };
  const { there, missing } = partThere(full);
  if (!fs.existsSync(there) || !isInside(project, path.join(fs.realpathSync(there), ...missing))) return { why: "outside" };
  if (missing.length > 0 && !fs.statSync(there).isDirectory()) return { why: "below_a_file", file: path.basename(there) };
  return undefined;
}
