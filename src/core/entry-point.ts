/**
 * Whether a module is the program being run, rather than imported.
 *
 * This is the one such check: the MCP server and the scripts all call it. A
 * wrong answer is silent (the server exits 0 without serving, a gate passes
 * without checking anything), and each way of getting it wrong was once in a
 * copy of its own.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/**
 * Whether the module at `moduleUrl` (its `import.meta.url`) is what Node was
 * asked to run (`process.argv[1]`).
 *
 * Comparing with `file://${argv1}` fails on Windows (`D:\a\...` against
 * `file:///D:/a/...`) and for a path that needs percent-encoding, such as one
 * with a space; `pathToFileURL` handles both. The real path is compared too,
 * because Node names the main module by it but keeps the path it was given in
 * `process.argv[1]`, and npm installs a command on macOS and Linux as a
 * symlink (`node_modules/.bin/pixelcheck-mcp`).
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
