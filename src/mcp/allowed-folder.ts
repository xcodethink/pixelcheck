/**
 * The folders a tool may read scenario and persona files from.
 *
 * `scenarios_dir` and `personas_dir` come from an AI client, which may be
 * acting on a web page's words. A folder is read when its real path (links
 * followed) is in the project the server was started in, in a folder that
 * ships with PixelCheck, or in one that PIXELCHECK_SCENARIO_DIRS names
 * (separated as in PATH).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

/** `dir` with every link in it followed; the part that does not exist is kept as written. */
function realPath(dir: string): string {
  const missing: string[] = [];
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      return path.join(fs.realpathSync.native(at), ...missing);
    } catch {
      if (path.dirname(at) === at) return dir;
      missing.unshift(path.basename(at));
    }
  }
}

function allowedRoots(): string[] {
  const project = realPath(process.cwd());
  const packageDir = fileURLToPath(new URL("../..", import.meta.url));
  const named = (process.env.PIXELCHECK_SCENARIO_DIRS ?? "")
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter((d) => d !== "")
    .map((d) => path.resolve(d));
  return [
    // A client can start the server in the root folder, and the whole
    // machine is not a project.
    ...(project === path.parse(project).root ? [] : [project]),
    path.join(packageDir, "scenarios"),
    path.join(packageDir, "personas"),
    ...named,
  ].map(realPath);
}

function isIn(dir: string, root: string): boolean {
  const rest = path.relative(root, dir);
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest));
}

/**
 * Throw unless `dir`, as a client gave it, is a folder the server may read.
 * The answer does not say whether a refused folder exists.
 */
export function assertFolderAllowed(dir: string): void {
  const resolved = path.resolve(dir);
  const real = realPath(resolved);
  if (allowedRoots().some((root) => isIn(real, root))) return;
  throw new Error(
    "This folder is not read. Your user can allow it with PIXELCHECK_SCENARIO_DIRS in the PixelCheck MCP server's environment.\n" +
      `The entry is PIXELCHECK_SCENARIO_DIRS=${resolved}, and the server has to be restarted. ` +
      "Scenario and persona files are read only from the project the server was started in, the folders that come with PixelCheck, and those that this variable names.",
  );
}

/**
 * Read each `.yaml` and `.yml` file of a folder with `read`. The ones it
 * throws for are only counted: a folder can hold files that are something
 * else, and their names are not the caller's business.
 */
export function readEach<T>(dir: string, read: (file: string) => T): { found: Array<{ file: string; value: T }>; others: number } {
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();
  const found: Array<{ file: string; value: T }> = [];
  for (const file of files) {
    try {
      found.push({ file, value: read(path.join(dir, file)) });
    } catch {
      // Counted below.
    }
  }
  return { found, others: files.length - found.length };
}

/** What the reply says of the files {@link readEach} only counted. */
export function othersNotice(others: number, kind: "scenario" | "persona"): string | null {
  if (others === 0) return null;
  return (
    `${others} other YAML ${others === 1 ? `file there is not a valid ${kind}` : `files there are not valid ${kind}s`} and not listed. ` +
    "`pixelcheck run --dry-run` in the project says what is wrong."
  );
}
