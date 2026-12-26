/**
 * `pixelcheck install agent`: install the natural-language component into
 * PixelCheck's own folder, for people who do not have it in their project.
 *
 * The package ships `agent-component/`, a manifest and a lockfile that name
 * every package of the component at one version with its SHA-512 checksum.
 * `npm ci` installs exactly those and refuses a download whose checksum
 * differs. No package's own install script runs.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { AGENT_ENTRY, agentComponentDir } from "../core/agent-component.js";
import { renameFolder } from "../core/browser-install.js";
import { withFileLock } from "../core/file-lock.js";
import { setByProjectEnv } from "../core/project-env.js";

/** The manifest and lockfile this version of PixelCheck installs from. */
export const AGENT_MANIFEST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../agent-component");

const MANIFEST = "package.json";
const LOCK = "package-lock.json";

export interface InstallAgentResult {
  status: "already-present" | "installed" | "error";
  message: string;
}

export interface InstallAgentOptions {
  onProgress?: (line: string) => void;
  /** Where to install from and to, for tests. */
  manifestDir?: string;
  target?: string;
}

/**
 * Settings that would make npm install somewhere else, leave packages out or
 * run their scripts. A user's own `.npmrc` still decides the registry, the
 * proxy and the cache.
 */
const NPM_ARGS = [
  "ci",
  "--ignore-scripts",
  "--omit=dev",
  "--include=optional",
  "--global=false",
  "--workspaces=false",
  "--dry-run=false",
  "--package-lock=true",
  "--install-strategy=hoisted",
  "--legacy-peer-deps=false",
  "--no-audit",
  "--no-fund",
  "--loglevel=error",
];

interface Exit {
  code: number | null;
  output: string;
}

/** Run a program and collect what it prints. Rejects when it cannot be started. */
function run(command: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; shell?: boolean }): Promise<Exit> {
  return new Promise((resolve, reject) => {
    // With a shell, one command line: Node joins the arguments unquoted
    // anyway, and every one here is a plain word.
    const child = opts.shell
      ? spawn([command, ...args].join(" "), { cwd: opts.cwd, env: opts.env, shell: true })
      : spawn(command, args, { cwd: opts.cwd, env: opts.env });
    let output = "";
    const collect = (chunk: Buffer): void => {
      output = (output + chunk.toString("utf8")).slice(-8_000);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
}

/** This process's environment without what a project's `.env` added to it. */
function environment(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !setByProjectEnv(name)));
}

/**
 * Whether Windows would find npm. There a shell starts it, and what a shell
 * says about a command it cannot find is in the language of the system.
 */
function windowsHasNpm(env: NodeJS.ProcessEnv): boolean {
  const name = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  const dirs = (name ? (env[name] ?? "") : "").split(";").map((dir) => dir.replace(/^"|"$/g, ""));
  return dirs.some((dir) => dir !== "" && ["npm.cmd", "npm.exe", "npm.bat"].some((file) => fs.existsSync(path.join(dir, file))));
}

/** Why npm failed, in one sentence. */
function npmFailure(output: string): string {
  if (/\bEINTEGRITY\b/.test(output)) {
    return "a downloaded package did not match its recorded checksum, so it was refused";
  }
  const network = /\b(ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ERR_SOCKET_TIMEOUT|ENOTCACHED)\b/.exec(output);
  if (network) return `npm could not reach the package registry (${network[1]})`;
  const lines = output.split("\n").map((l) => l.replace(/^npm (?:error|ERR!)\s*/, "").trim());
  return `npm failed: ${lines.filter((l) => l && !/complete log of this run|^\S*_logs/.test(l)).slice(0, 4).join("; ") || "no output"}`;
}

/** Whether the component in `dir` can be loaded, checked in a process of its own. */
async function loads(dir: string): Promise<boolean> {
  const entry = path.join(dir, AGENT_ENTRY);
  if (!fs.existsSync(entry)) return false;
  return run(process.execPath, [entry], { cwd: dir, env: environment() }).then(
    ({ code }) => code === 0,
    () => false,
  );
}

function readOrEmpty(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** Whether `dir` was installed from the lockfile this version of PixelCheck ships. */
export function isShippedAgent(dir: string, manifestDir = AGENT_MANIFEST_DIR): boolean {
  return readOrEmpty(path.join(dir, LOCK)) === fs.readFileSync(path.join(manifestDir, LOCK), "utf8");
}

/** Install the component, unless the version this PixelCheck ships is there and loads. */
export async function installAgentComponent(opts: InstallAgentOptions = {}): Promise<InstallAgentResult> {
  const target = opts.target ?? agentComponentDir();
  const manifestDir = opts.manifestDir ?? AGENT_MANIFEST_DIR;
  const progress = opts.onProgress ?? (() => {});
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    return await withFileLock(`${target}.lock`, () => install(target, manifestDir, progress), {
      timeoutMs: 10 * 60_000,
      staleAfterMs: 5 * 60_000,
      refreshMs: 30_000,
      maxBackoffMs: 500,
    });
  } catch (err) {
    return { status: "error", message: failed(target, err instanceof Error ? err.message : String(err)) };
  }
}

function failed(target: string, why: string): string {
  const kept = fs.existsSync(target) ? "Nothing was changed: the copy that was there stays" : "Nothing was installed";
  return `Could not install the natural-language component: ${why}. ${kept}.`;
}

/** Runs with the install lock held. */
async function install(target: string, manifestDir: string, progress: (line: string) => void): Promise<InstallAgentResult> {
  const lock = fs.readFileSync(path.join(manifestDir, LOCK), "utf8");
  const { packages } = JSON.parse(lock) as { packages: Record<string, { version?: string }> };
  const what = `Stagehand ${packages["node_modules/@browserbasehq/stagehand"]?.version}`;
  if (isShippedAgent(target, manifestDir) && (await loads(target))) {
    return { status: "already-present", message: `${what} is already installed in ${target}` };
  }

  // With the lock held, nobody else is installing: these are leftovers.
  const parent = path.dirname(target);
  for (const name of fs.readdirSync(parent)) {
    if (new RegExp(`^${path.basename(target)}\\.(?:partial|replaced)-\\d+$`).test(name)) {
      fs.rmSync(path.join(parent, name), { recursive: true, force: true });
    }
  }

  const staging = `${target}.partial-${process.pid}`;
  const replaced = `${target}.replaced-${process.pid}`;
  try {
    fs.mkdirSync(staging, { mode: 0o700 });
    fs.copyFileSync(path.join(manifestDir, MANIFEST), path.join(staging, MANIFEST));
    fs.writeFileSync(path.join(staging, LOCK), lock);
    fs.writeFileSync(path.join(staging, AGENT_ENTRY), 'export { Stagehand } from "@browserbasehq/stagehand";\n');

    progress(`Installing ${what} (${Object.keys(packages).length - 1} packages, checksums verified) into ${target} ...`);
    const windows = process.platform === "win32";
    const env = environment();
    const notFound = "npm was not found on PATH";
    if (windows && !windowsHasNpm(env)) return { status: "error", message: failed(target, notFound) };
    let npm: Exit;
    try {
      // npm is a .cmd shim on Windows, which Node only starts through a shell.
      npm = await run("npm", NPM_ARGS, { cwd: staging, env, shell: windows });
    } catch (err) {
      const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      return {
        status: "error",
        message: failed(target, missing ? notFound : `npm could not be started: ${(err as Error).message}`),
      };
    }
    if (npm.code !== 0) return { status: "error", message: failed(target, npmFailure(npm.output)) };
    if (!(await loads(staging))) return { status: "error", message: failed(target, "the installed copy cannot be loaded") };

    const had = fs.existsSync(target);
    if (had) await renameFolder(target, replaced);
    try {
      await renameFolder(staging, target);
    } catch (err) {
      if (had) await renameFolder(replaced, target);
      throw err;
    }
    return { status: "installed", message: `${what} installed in ${target}` };
  } finally {
    // What cannot be removed now is cleared by the next install. The old copy
    // is kept when it could not be put back.
    for (const dir of fs.existsSync(target) ? [staging, replaced] : [staging]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Left for the next install.
      }
    }
  }
}
