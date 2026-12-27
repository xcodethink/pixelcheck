/**
 * The natural-language component: Stagehand, which turns an instruction such
 * as "Click Save" into an action on the page. It is optional, and this is the
 * only place that loads it.
 *
 * Two copies can be there. The one next to PixelCheck, in the project's
 * `node_modules` (or the global one), is found the way Node finds any
 * package. The other is what `pixelcheck install agent` puts in PixelCheck's
 * own folder. The first is used when it is a version PixelCheck supports.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import { pixelcheckHome } from "./home-dir.js";
import { setByProjectEnv } from "./project-env.js";
import type { StagehandCtor } from "./stagehand-wrapper.js";

/**
 * The Stagehand versions PixelCheck works with: the peer range in
 * package.json, which a test pins this to.
 */
export const AGENT_VERSIONS = "~3.7.4";

/** The command that installs it, as messages show it. */
export const AGENT_INSTALL_COMMAND = "pixelcheck install agent";

/** The file in the installed folder that exports the class. */
export const AGENT_ENTRY = "index.mjs";

const PACKAGE_PATH = ["@browserbasehq", "stagehand"];

/** Where the component is looked for. */
export interface AgentLookup {
  /** The `node_modules` folders Node searches from PixelCheck, nearest first. */
  searchPaths: readonly string[];
  /** Import the package the way Node resolves it from PixelCheck. */
  importProject: () => Promise<unknown>;
  /** The folder `pixelcheck install agent` installs into. */
  home: string;
}

export type AgentLookupResult =
  | {
      found: true;
      Stagehand: StagehandCtor;
      from: "project" | "pixelcheck";
      /** Unknown when the package manager keeps no `node_modules` folder. */
      version?: string;
      dir?: string;
    }
  | {
      found: false;
      /** Whether there is a copy, though not one that can be used. */
      installed: boolean;
      /** What is wrong with the copies that are there; empty when there are none. */
      problem: string;
    };

/**
 * The folder `pixelcheck install agent` installs into and the component is
 * loaded from. It holds code, so a project's `.env` cannot move it: the
 * author of a repository you checked out would choose what PixelCheck runs.
 */
export function agentComponentDir(): string {
  const moved = setByProjectEnv("PIXELCHECK_HOME");
  return path.join(moved ? path.join(os.homedir(), ".pixelcheck") : pixelcheckHome(), "agent");
}

function defaultLookup(): AgentLookup {
  return {
    searchPaths: createRequire(import.meta.url).resolve.paths(PACKAGE_PATH.join("/")) ?? [],
    importProject: () => import("@browserbasehq/stagehand"),
    home: agentComponentDir(),
  };
}

/** The version of the copy in a `node_modules` folder, or undefined when there is none. */
function versionIn(nodeModules: string): string | undefined {
  try {
    const manifest = path.join(nodeModules, ...PACKAGE_PATH, "package.json");
    const { version } = JSON.parse(fs.readFileSync(manifest, "utf8")) as { version?: unknown };
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `version` is in {@link AGENT_VERSIONS}: the same major and minor, at that patch or later. */
function isSupported(version: string): boolean {
  const parts = (v: string): number[] => v.split(".").map(Number);
  const [major, minor, patch] = parts(AGENT_VERSIONS.slice(1));
  // A prerelease such as 3.7.5-beta.1 is in no `~` range: its patch is not a number.
  const [m, n, p] = parts(version);
  return m === major && n === minor && p! >= patch!;
}

/** The class in a loaded module, or an error that says there is none. */
function classIn(mod: unknown): StagehandCtor {
  const Stagehand = (mod as { Stagehand?: StagehandCtor } | null)?.Stagehand;
  if (!Stagehand) throw new Error("it exports no Stagehand class");
  return Stagehand;
}

/** Load the component from the first copy that can be used. */
export async function findAgentComponent(lookup: AgentLookup = defaultLookup()): Promise<AgentLookupResult> {
  const problems: string[] = [];
  const unsupported = (version: string, dir: string): string =>
    `Found ${version} in ${dir}, and this version of PixelCheck works with ${AGENT_VERSIONS}.`;
  const broken = (dir: string, err: unknown): string =>
    `The copy in ${dir} cannot be loaded: ${err instanceof Error ? err.message : String(err)}`;

  const nodeModules = lookup.searchPaths.find((dir) => versionIn(dir) !== undefined);
  const projectVersion = nodeModules && versionIn(nodeModules);
  const projectDir = nodeModules && path.join(nodeModules, ...PACKAGE_PATH);
  if (projectVersion && !isSupported(projectVersion)) {
    problems.push(unsupported(projectVersion, projectDir!));
  } else {
    // Tried even when no folder has it: Yarn's Plug'n'Play has no folders to
    // look in. A failure then means it is not installed.
    try {
      const Stagehand = classIn(await lookup.importProject());
      return { found: true, Stagehand, from: "project", version: projectVersion, dir: projectDir };
    } catch (err) {
      if (projectDir) problems.push(broken(projectDir, err));
    }
  }

  const homeVersion = versionIn(path.join(lookup.home, "node_modules"));
  if (homeVersion && !isSupported(homeVersion)) {
    problems.push(unsupported(homeVersion, lookup.home));
  } else if (homeVersion) {
    try {
      const entry = pathToFileURL(path.join(lookup.home, AGENT_ENTRY)).href;
      const Stagehand = classIn(await import(/* @vite-ignore */ entry));
      return { found: true, Stagehand, from: "pixelcheck", version: homeVersion, dir: lookup.home };
    } catch (err) {
      problems.push(broken(lookup.home, err));
    }
  }
  return { found: false, installed: problems.length > 0, problem: problems.join(" ") };
}

/**
 * The component's class, or an error that says what needs it and how to
 * install it. Call it before opening a browser: the message says none was.
 *
 * `who` starts the sentence "<who> needs it", e.g. "An `act` step".
 */
export async function requireAgentComponent(who: string, lookup: AgentLookup = defaultLookup()): Promise<StagehandCtor> {
  const result = await findAgentComponent(lookup);
  if (result.found) return result.Stagehand;
  // An MCP reply keeps 200 characters of the first line, so it says what to do.
  const key = process.env.ANTHROPIC_API_KEY ? "" : " and set ANTHROPIC_API_KEY";
  const lines = [
    `Stagehand not installed. Run \`${AGENT_INSTALL_COMMAND}\`${key}, then try again. No browser was opened.`,
    `${who} needs it to act on natural-language instructions. It is optional and not part of the default install: ` +
      `the command puts about 125 MB into ${lookup.home} and does not change your project.`,
  ];
  if (result.problem) lines.push(result.problem);
  throw new Error(lines.join("\n"));
}
