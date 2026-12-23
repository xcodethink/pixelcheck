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
 * file: then the file's author is sending their own key where they chose.
 *
 * Variables that make a process load other code: `NODE_OPTIONS`, the
 * dynamic loader's `LD_*` and `DYLD_*`, and `PLAYWRIGHT_BROWSERS_PATH`,
 * which picks the browser binary. They do not change PixelCheck itself,
 * which has already started, but the browser and the browser download it
 * starts inherit them, so a `.env` could run a program of its author's.
 * They are always skipped.
 *
 * Each skip is logged as a warning that names the variable, never its
 * value. Set the variable in the shell to use it.
 */

/** Variables that send the Anthropic key elsewhere. */
const KEY_DESTINATIONS: readonly string[] = ["ANTHROPIC_BASE_URL"];

/** Variables that hold the Anthropic key. */
const KEY_NAMES: readonly string[] = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** Variables that make the processes PixelCheck starts load other code. */
const CODE_LOADERS: ReadonlySet<string> = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "PLAYWRIGHT_BROWSERS_PATH",
]);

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
  // The key in effect comes from this file only if the file sets one and
  // the environment has none of its own.
  const keyFromFile = KEY_NAMES.some((n) => parsed[n] !== undefined) && !KEY_NAMES.some(has);
  const loaded: string[] = [];
  const keyElsewhere: string[] = [];
  const loadsCode: string[] = [];
  for (const [name, value] of Object.entries(parsed)) {
    if (has(name)) continue;
    if (KEY_DESTINATIONS.includes(name) && !keyFromFile) {
      keyElsewhere.push(name);
      continue;
    }
    if (CODE_LOADERS.has(name)) {
      loadsCode.push(name);
      continue;
    }
    env[name] = value;
    loaded.push(name);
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
