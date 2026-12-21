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
 * `p` made absolute, with symbolic links resolved when it exists. A write
 * lands in the resolved folder: a `reports` link to the project folder is
 * the project folder.
 */
function realPath(p: string): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/**
 * `p` as written (made absolute) and with links resolved. The checks
 * below compare every form of the folder with every form of the folders
 * they protect, so a link on either side cannot hide that one holds the
 * other: a home directory that is itself a link still has the folder
 * above it as an ancestor.
 */
function bothForms(p: string): string[] {
  const abs = path.resolve(p);
  const real = realPath(abs);
  return real === abs ? [abs] : [abs, real];
}

/** True when `inner` is `outer` or lies inside it. */
function isWithin(inner: string, outer: string): boolean {
  const rel = path.relative(outer, inner);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** True when a `*` .gitignore in `dir` would hide only reports. */
export function isReportsOnlyDir(dir: string): boolean {
  const kept = [...bothForms(process.cwd()), ...bothForms(os.homedir())];
  for (const form of bothForms(dir)) {
    if (form === path.parse(form).root) return false;
    if (kept.some((k) => isWithin(k, form))) return false;
    if (fs.existsSync(path.join(form, ".git"))) return false;
  }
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
    if (!fs.statSync(abs).isDirectory() || !isReportsOnlyDir(dir)) return false;
    fs.writeFileSync(path.join(abs, ".gitignore"), REPORTS_GITIGNORE, { flag: "wx" });
    return true;
  } catch {
    // Already there (EEXIST), or the folder is not writable: either way the
    // report itself is unaffected.
    return false;
  }
}
