/**
 * Which copy of Playwright Test runs a project's tests.
 *
 * A test file and the runner must load the same copy: Playwright refuses to
 * run a test that was declared with another one. So the project's own
 * `@playwright/test` is used when it is installed, then its `playwright`
 * (which holds the same runner), and only a project with neither gets the
 * copy PixelCheck ships. With that copy the imports in the test files lead
 * nowhere by themselves; `aliases` says where they go instead, and
 * module-hook.ts makes the runner follow it.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

/** One importable name, as file URLs: for `import`, and for `require`. */
export interface ModuleAlias {
  import: string;
  require: string;
}

export interface PlaywrightCopy {
  /** Whose copy it is. */
  from: "project" | "pixelcheck";
  version: string;
  /** The script that runs the tests. */
  cli: string;
  /** Where names the project cannot resolve lead, by name. Empty when its own `@playwright/test` is used. */
  aliases: Record<string, ModuleAlias>;
}

interface Package {
  dir: string;
  version: string;
  bin?: string | Record<string, string>;
  exports?: Record<string, unknown>;
}

function readPackage(dir: string): Package | null {
  try {
    const real = fs.realpathSync(dir);
    const json = JSON.parse(fs.readFileSync(path.join(real, "package.json"), "utf8")) as Omit<Package, "dir">;
    return typeof json.version === "string" ? { ...json, dir: real } : null;
  } catch {
    return null;
  }
}

/** The package a file in `folder` would import as `name`: the nearest `node_modules` that has it. */
function installedIn(folder: string, name: string): Package | null {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const found = readPackage(path.join(dir, "node_modules", name));
    if (found) return found;
    if (dir === path.dirname(dir)) return null;
  }
}

function cliOf(pkg: Package): string | null {
  const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.playwright;
  return bin ? path.join(pkg.dir, bin) : null;
}

/** The files `subpath` of the package stands for, when it names one for `import` and one for `require`. */
function aliasOf(pkg: Package, subpath: string): ModuleAlias | null {
  const entry = pkg.exports?.[subpath] as Partial<ModuleAlias> | undefined;
  if (typeof entry?.import !== "string" || typeof entry.require !== "string") return null;
  return {
    import: pathToFileURL(path.join(pkg.dir, entry.import)).href,
    require: pathToFileURL(path.join(pkg.dir, entry.require)).href,
  };
}

/** `pkg`, the package `playwright`, as the runner for a project without `@playwright/test`. */
function asRunner(pkg: Package | null, from: PlaywrightCopy["from"]): PlaywrightCopy | null {
  const cli = pkg && cliOf(pkg);
  const test = pkg && aliasOf(pkg, "./test");
  const library = pkg && aliasOf(pkg, ".");
  if (!cli || !test || !library) return null;
  return {
    from,
    version: pkg.version,
    cli,
    aliases: { "@playwright/test": test, "playwright/test": test, playwright: library },
  };
}

/** The copy that runs the tests of the project in `projectDir`. */
export function resolvePlaywright(projectDir: string): PlaywrightCopy {
  const own = installedIn(projectDir, "@playwright/test");
  const ownCli = own && cliOf(own);
  if (ownCli) return { from: "project", version: own.version, cli: ownCli, aliases: {} };

  const shippedDir = path.dirname(createRequire(import.meta.url).resolve("playwright/package.json"));
  const library = installedIn(projectDir, "playwright");
  const shared = library !== null && library.dir === fs.realpathSync(shippedDir);
  const copy = (shared ? null : asRunner(library, "project")) ?? asRunner(readPackage(shippedDir), "pixelcheck");
  if (!copy) throw new Error(`The Playwright in ${shippedDir} has no test runner. Reinstall PixelCheck.`);
  return copy;
}

/** The `playwright-core` that `copy` drives its browsers with: its folder, or null when it is not where an import looks. */
export function coreOf(copy: PlaywrightCopy): string | null {
  const from = path.dirname(copy.cli);
  // `@playwright/test` has it through `playwright`, and in old versions by itself.
  const library = installedIn(from, "playwright");
  return ((library && installedIn(library.dir, "playwright-core")) ?? installedIn(from, "playwright-core"))?.dir ?? null;
}
