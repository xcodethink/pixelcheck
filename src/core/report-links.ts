/**
 * Addresses of a run's files, as its HTML reports write them.
 */
import * as path from "node:path";

/**
 * `file` as a link from a page in `runDir`: relative, so the folder can be
 * moved and the page names no folder of this machine; forward slashes on
 * every system; and encoded, since a step's id can hold a `#` or a `?`.
 * Undefined for a file that is not in the folder: the link would point at
 * something the report does not come with.
 */
export function reportLink(runDir: string, file: string): string | undefined {
  const parts = path.relative(runDir, file).split(path.sep);
  if (parts[0] === "" || parts[0] === ".." || path.isAbsolute(parts.join(path.sep))) return undefined;
  return parts.map(encodeURIComponent).join("/");
}
