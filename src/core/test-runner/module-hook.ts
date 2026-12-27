/**
 * What the test runner's process loads before Playwright does, as a `data:`
 * address for Node's `--import`. Node passes the option on to the worker
 * processes Playwright starts, and to nothing else, so a dev server that the
 * tests start does not get it.
 *
 * It does three things:
 *
 * - leads the names in `aliases` to the chosen copy of Playwright. The
 *   alternative, a temporary tsconfig with `paths`, replaces the tsconfig
 *   lookup of every file, so the project's own path aliases stop working
 *   unless all its tsconfig files are found and merged, and it leaves a file
 *   in the project when the run is killed;
 * - gives Firefox and WebKit a home folder of their own, and writes down the
 *   folders of every browser (browser-folders.ts);
 * - ends the run when the process that started it is gone. A PixelCheck that
 *   is killed outright cannot stop the run it started, which has a process
 *   group of its own.
 */
import { folderSource } from "./browser-folders.js";
import type { ModuleAlias } from "./resolve-playwright.js";

/** How often the runner looks whether its starter is still there. */
const PARENT_CHECK_MS = 1_000;
/** How long Playwright then gets to close its browsers and web server. */
const ORPHAN_GRACE_MS = 3_000;

const asModule = (source: string): string => `data:text/javascript,${encodeURIComponent(source)}`;

/**
 * `registerHooks` covers `import` and `require` alike. Node before 22.15 does
 * not have it: there, `import` goes through `register` and `require` through
 * the function Node resolves file names with, which Playwright replaces the
 * same way.
 */
function aliasSource(aliases: Record<string, ModuleAlias>): string {
  const table = JSON.stringify(aliases);
  const forImport =
    `const aliases = new Map(Object.entries(${table}));` +
    `export const resolve = (name, context, next) => aliases.has(name) ? { url: aliases.get(name).import, shortCircuit: true } : next(name, context);`;
  return `
import * as nodeModule from "node:module";
import { fileURLToPath } from "node:url";
const aliases = new Map(Object.entries(${table}));
if (nodeModule.registerHooks) {
  nodeModule.registerHooks({
    resolve(name, context, next) {
      const alias = aliases.get(name);
      if (!alias) return next(name, context);
      return { url: context.conditions.includes("import") ? alias.import : alias.require, shortCircuit: true };
    },
  });
} else {
  const Module = nodeModule.Module;
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (name, ...rest) {
    const alias = aliases.get(name);
    return alias ? fileURLToPath(alias.require) : resolveFilename.call(this, name, ...rest);
  };
  nodeModule.register(${JSON.stringify(asModule(forImport))});
}
`;
}

/**
 * Only in the runner itself: a worker has a channel to the runner
 * (`process.send`) and ends when that closes. The interrupt is what Ctrl-C
 * sends; Windows has none, and there Playwright closes its browsers as the
 * process exits.
 */
const ORPHAN_WATCH_SOURCE = `
if (!process.send) {
  const parent = process.ppid;
  const parentGone = () => {
    if (process.ppid !== parent) return true;
    try {
      process.kill(parent, 0);
      return false;
    } catch (err) {
      return err.code === "ESRCH";
    }
  };
  const timer = setInterval(() => {
    if (!parentGone()) return;
    clearInterval(timer);
    if (process.platform === "win32") process.exit(130);
    process.kill(process.pid, "SIGINT");
    setTimeout(() => process.exit(130), ${ORPHAN_GRACE_MS});
  }, ${PARENT_CHECK_MS});
  timer.unref();
}
`;

/** The value for `--import`. `browserFolders` is where the run's browsers get their home folders. */
export function runnerPreload(aliases: Record<string, ModuleAlias>, browserFolders?: string): string {
  return asModule(
    (Object.keys(aliases).length > 0 ? aliasSource(aliases) : "") +
      (browserFolders === undefined ? "" : folderSource(browserFolders)) +
      ORPHAN_WATCH_SOURCE,
  );
}
