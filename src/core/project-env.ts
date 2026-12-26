import * as fs from "node:fs";
import dotenv from "dotenv";
import { getLogger } from "./logger.js";

/**
 * The project `.env` (in the directory the command line runs from) loads
 * whole, as dotenv does, except for two kinds of variable that a
 * repository checked out from someone else could use against you.
 *
 * `ANTHROPIC_BASE_URL`: the Anthropic SDK and the AI SDK send the API key
 * to whatever address it names, so a `.env` naming a server of its
 * author's would receive your key, from your shell or
 * `~/.pixelcheck/.env`. It is taken only when the key comes from the same
 * file, set and not empty: then the file's author is sending their own key
 * where they chose.
 *
 * Variables that make a process load other code: `NODE_OPTIONS`, every
 * variable of the dynamic loader (`LD_*`, `DYLD_*`), and
 * `PLAYWRIGHT_BROWSERS_PATH`, which picks the browser binary. They do
 * not change PixelCheck itself,
 * which has already started, but the browser and the browser download it
 * starts inherit them, so a `.env` could run a program of its author's.
 * They are always skipped.
 *
 * Names are matched in any letter case, as Windows reads them. Each skip
 * is logged as a warning that names the variable, never its value. Set the
 * variable in the shell to use it.
 */

/** Variables that send the Anthropic key elsewhere. */
const KEY_DESTINATIONS: readonly string[] = ["ANTHROPIC_BASE_URL"];

/** Variables that hold the Anthropic key. */
const KEY_NAMES: readonly string[] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/**
 * Variables that make the processes PixelCheck starts load other code:
 * these, and every name that starts with `LD_` or `DYLD_`.
 */
const CODE_LOADERS: ReadonlySet<string> = new Set(["NODE_OPTIONS", "PLAYWRIGHT_BROWSERS_PATH"]);

/**
 * Names are compared in upper case: on Windows the environment ignores
 * case, so `anthropic_base_url` there is `ANTHROPIC_BASE_URL`.
 */
function isKeyDestination(name: string): boolean {
  return KEY_DESTINATIONS.includes(name.toUpperCase());
}

function isCodeLoader(name: string): boolean {
  const upper = name.toUpperCase();
  return CODE_LOADERS.has(upper) || /^(?:LD|DYLD)_/.test(upper);
}

/** The names, in upper case, that a project env file put into this process's environment. */
const fromProject = new Set<string>();

/**
 * Whether `name` in `process.env` comes from the project's `.env` and not
 * from the shell. A setting that decides which code runs must not follow it.
 */
export function setByProjectEnv(name: string): boolean {
  return fromProject.has(name.toUpperCase());
}

/** Test seam: forget what earlier files loaded. */
export function forgetProjectEnvForTests(): void {
  fromProject.clear();
}

/**
 * Load the project env file at `file` into `env`. A variable `env` already
 * has, from the shell, keeps its value. A missing or unreadable file loads
 * nothing. Returns the names loaded and the names skipped; values are never
 * logged.
 */
export function loadProjectEnvFile(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): { loaded: string[]; skipped: string[] } {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { loaded: [], skipped: [] };
  }
  const parsed = dotenv.parse(text);
  const has = (name: string): boolean => Object.prototype.hasOwnProperty.call(env, name);
  // Whether the environment holds `name` in any case.
  const hasInAnyCase = (name: string): boolean => Object.keys(env).some((k) => k.toUpperCase() === name);
  // The key in effect comes from this file only if the file sets one, under
  // its exact name and not empty, and the environment has none of its own.
  // An empty key would leave the key to ~/.pixelcheck/.env or a later
  // setting, and a name in another case is not the key on every system.
  const keyFromFile =
    KEY_NAMES.some((n) => (parsed[n] ?? "").trim() !== "") && !KEY_NAMES.some(hasInAnyCase);
  const loaded: string[] = [];
  const keyElsewhere: string[] = [];
  const loadsCode: string[] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (has(name)) continue;
    if (isKeyDestination(name) && !keyFromFile) {
      keyElsewhere.push(name);
      continue;
    }
    if (isCodeLoader(name)) {
      loadsCode.push(name);
      continue;
    }
    env[name] = value;
    loaded.push(name);
    if (env === process.env) fromProject.add(name.toUpperCase());
  }
  const log = getLogger("project-env");
  if (keyElsewhere.length > 0) {
    log.warn(
      { file, names: keyElsewhere },
      `skipped ${keyElsewhere.join(", ")} in ${file}: it would send an API key that does not come from this file to another server. Set it in the shell instead if you mean it.`,
    );
  }
  if (loadsCode.length > 0) {
    log.warn(
      { file, names: loadsCode },
      `skipped ${loadsCode.join(", ")} in ${file}: the browser and the browser download would load code it names. Set it in the shell instead if you mean it.`,
    );
  }
  return { loaded, skipped: [...keyElsewhere, ...loadsCode] };
}
