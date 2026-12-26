/**
 * The folder of one run under a reports folder, and the run's id: the time
 * it started and its tag.
 */
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Create the run's own folder under `outputRoot` and return its name, which
 * is the run's id: `<stamp>_<tag>`.
 *
 * The stamp is the start time to the second, so two runs that start in the
 * same second with the same tag want the same folder: an AI client sends
 * parallel `audit_url` calls milliseconds apart. Shared, they wrote one
 * `audit.json`, overwrote each other's screenshots and corrupted the
 * network log, and every caller was pointed at the same report. The folder
 * is now created exclusively; when the name is taken, the next free one of
 * `<stamp>-2_<tag>`, `<stamp>-3_<tag>` and so on is used. The number goes
 * with the time, not after the tag, because the history database reads the
 * tag as everything after the time.
 */
export function claimRunDir(
  outputRoot: string,
  stamp: string,
  tag: string,
): { runId: string; runDir: string } {
  makeReportsFolder(outputRoot);
  for (let n = 1; n <= 1000; n++) {
    const runId = n === 1 ? `${stamp}_${tag}` : `${stamp}-${n}_${tag}`;
    const runDir = path.join(outputRoot, runId);
    try {
      fs.mkdirSync(runDir, { mode: 0o700 });
      return { runId, runDir };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error(
    `No free run folder for ${stamp}_${tag} in ${outputRoot}: 1000 runs started in the same second.`,
  );
}

/**
 * Create the reports folder and its parents, or say which folder could not
 * be written and how to choose another. Node's recursive mkdir reports a
 * parent it could not create as ENOENT on the folder itself ("no such file
 * or directory, mkdir '/reports/mcp'"), which reads as if the folder were
 * only missing.
 */
function makeReportsFolder(dir: string): void {
  // A folder that exists needs nothing made. On Windows, mkdir of a drive
  // root fails with EPERM even where the drive is writable.
  if (isFolder(dir)) return;
  try {
    // mode 0o700 — owner-only: per-run reports may contain
    // screenshots / DOM / LLM responses about user-private content.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "an error";
    const parent = nearestExistingFolder(dir);
    // A permission error names the folder it was creating in, also where
    // the access check cannot see the rule that refused it (an ACL on
    // Windows); Node's ENOENT for a parent it could not create is caught by
    // the access check.
    const denied = DENIED_CODES.has(code) || !writable(parent);
    // Line 1 stays short, since an MCP reply keeps only its first 200
    // characters; the next line is kept whole.
    const head = denied
      ? `Could not create the reports folder: ${parent} is not writable by this process (${code}).`
      : `Could not create the reports folder: ${(err as Error).message}`;
    const cwd = process.cwd();
    const fix = isInside(dir, cwd)
      ? `Reports go under the working directory, ${cwd}. Run from a folder you can write to, give the CLI another folder with --out, ` +
        "or set the MCP server's working directory (cwd) in the client's configuration."
      : "Choose a folder this process can write to.";
    throw new Error(`${head}\nThe reports folder is ${dir}. ${fix}`, { cause: err });
  }
}

const DENIED_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

function isFolder(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** The nearest folder above `dir` that exists. */
function nearestExistingFolder(dir: string): string {
  let d = path.dirname(dir);
  while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d);
  return d;
}

function writable(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isInside(dir: string, parent: string): boolean {
  const rel = path.relative(parent, dir);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The tag of the runs the calling AI judged (caller-audit/). It is how the
 * history, which has no column for it, knows them from a model's runs, so no
 * other run may have it.
 */
export const CALLER_TAG = "caller";

/** `tag` as a run's id writes it. Throws for the reserved one. */
export function checkedTag(tag: string): string {
  const written = tag.replace(/[^a-z0-9_-]/gi, "_").toLowerCase();
  if (written === CALLER_TAG) {
    throw new Error(`The tag "${CALLER_TAG}" is reserved for audits that the AI calling PixelCheck does itself. Choose another.`);
  }
  return written;
}

/** The start of a run's id: the local time, to the second. */
export function runStamp(d: Date = new Date()): string {
  return (
    d.getFullYear() +
    "-" +
    pad(d.getMonth() + 1) +
    "-" +
    pad(d.getDate()) +
    "_" +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
