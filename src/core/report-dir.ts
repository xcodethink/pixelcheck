/**
 * Keep report folders out of the user's git repository.
 *
 * The CLI and the MCP tools write audit, exploration, calibration and
 * benchmark reports under `./reports` in the folder they run from, which is
 * usually the user's project. A report holds screenshots, the network log,
 * page text and, for scenarios with `persistent_storage`, a browser profile;
 * a `git add .` used to commit all of it.
 *
 * {@link ensureReportsGitignore} writes a `.gitignore` containing `*` into
 * a report folder, the way test runners mark their cache folders. It never
 * replaces an existing `.gitignore`, and it refuses folders where `*` would
 * hide more than reports: the working directory or any folder above it, the
 * home directory or any folder above it, the filesystem root, and the top of
 * a git repository.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const REPORTS_GITIGNORE = [
  "# Written by PixelCheck. Reports can hold screenshots, network logs and page",
  "# text from the sites you test, so git ignores everything in this folder.",
  "# Delete this file if you want to commit them.",
  "*",
  "",
].join("\n");

/**
 * `p` made absolute, with symbolic links resolved when it exists. The
 * checks below look at the folder a write would really land in: a
 * `reports` link to the project folder is the project folder.
 */
function realPath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** True when `inner` is `outer` or lies inside it. */
function isWithin(inner: string, outer: string): boolean {
  const rel = path.relative(outer, inner);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when a `*` .gitignore in `dir` would hide only reports. */
export function isReportsOnlyDir(dir: string): boolean {
  const abs = realPath(dir);
  if (abs === path.parse(abs).root) return false;
  if (isWithin(realPath(process.cwd()), abs)) return false;
  if (isWithin(realPath(os.homedir()), abs)) return false;
  if (fs.existsSync(path.join(abs, ".git"))) return false;
  return true;
}

/**
 * Write `<dir>/.gitignore` with {@link REPORTS_GITIGNORE} when `dir` is a
 * folder that holds only reports and has no `.gitignore` yet. Returns true
 * when the file was written. Never throws.
 */
export function ensureReportsGitignore(dir: string): boolean {
  try {
    const abs = realPath(dir);
    if (!fs.statSync(abs).isDirectory() || !isReportsOnlyDir(abs)) return false;
    fs.writeFileSync(path.join(abs, ".gitignore"), REPORTS_GITIGNORE, { flag: "wx" });
    return true;
  } catch {
    // Already there (EEXIST), or the folder is not writable: either way the
    // report itself is unaffected.
    return false;
  }
}
