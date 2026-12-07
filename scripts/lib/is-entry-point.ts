import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Whether the module at `moduleUrl` is the script Node was asked to run.
 *
 * The gates used to compare `import.meta.url` with `file://${argv[1]}`.
 * That never matches on Windows (`D:\a\...` against `file:///D:/a/...`),
 * for a path that needs percent-encoding (a space), or under a symlink
 * (Node names the main module by its real path but keeps the link path in
 * `argv[1]`). The gate then skipped `main()` and exited 0 without checking
 * anything: on Windows CI, and locally from a linked checkout.
 */
export function isEntryPoint(moduleUrl: string, argv1: string | undefined): boolean {
  if (argv1 === undefined || argv1 === "") return false;
  if (moduleUrl === pathToFileURL(argv1).href) return true;
  try {
    return moduleUrl === pathToFileURL(realpathSync(argv1)).href;
  } catch {
    return false;
  }
}
