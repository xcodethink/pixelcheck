/**
 * Home folders for Firefox and WebKit, which keep files for all their
 * profiles in the user's own folders, whatever profile they are started
 * with. Each browser gets a temporary one that is deleted when it has ended.
 * A process that is killed leaves the folder to the next one (temp-dir.ts).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { deleteAtExit, keepAtExit } from "../delete-at-exit.js";
import { getLogger } from "../logger.js";
import { createOwnedTempDir } from "../temp-dir.js";

const log = getLogger("browser.home");

/**
 * The folders macOS puts in a home folder that lacks them, some of them so
 * that they cannot be deleted. It leaves alone the ones that are there.
 */
const MAC_HOME_FOLDERS = [
  "Desktop",
  "Documents",
  "Downloads",
  "Movies",
  "Music",
  "Pictures",
  "Public",
  "Library/Application Support",
  "Library/Caches",
  "Library/Preferences",
];

/** Data, because a test run's own process follows it too (test-runner/module-hook.ts). */
export interface HomeRules {
  /** What the folder has from the start. */
  folders: string[];
  /** Variables that name the folder. */
  home: string[];
  /** Variables that, set, would lead back out of it. */
  unset: string[];
  /** Variables that are set when they are not. */
  defaults: Record<string, string>;
}

/** What makes a browser on this system keep to a home folder of its own. */
export function homeRules(): HomeRules {
  return {
    folders: process.platform === "darwin" ? MAC_HOME_FOLDERS : [],
    home: ["HOME", "CFFIXED_USER_HOME"],
    unset: ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"],
    // The user's own fonts, and the permission to open a window, stay where they are.
    defaults:
      process.platform === "linux"
        ? { XDG_DATA_HOME: path.join(os.homedir(), ".local", "share"), XAUTHORITY: path.join(os.homedir(), ".Xauthority") }
        : {},
  };
}

/** A new home folder, or one to hold several. Whoever makes it deletes it with {@link deleteHome}. */
export function newHome(): string {
  const dir = createOwnedTempDir("pixelcheck-home-");
  deleteAtExit(dir);
  return dir;
}

/** The environment of a browser whose home folder is `home`, which gets what it has to have. */
export function environmentIn(home: string): Record<string, string | undefined> {
  const rules = homeRules();
  for (const folder of rules.folders) fs.mkdirSync(path.join(home, folder), { recursive: true, mode: 0o700 });
  const env: Record<string, string | undefined> = { ...rules.defaults, ...process.env };
  for (const name of rules.home) env[name] = home;
  for (const name of rules.unset) delete env[name];
  return env;
}

export async function deleteHome(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 });
    keepAtExit(dir);
  } catch (err) {
    // Still written to: deleted at exit, or by the next process.
    log.debug({ dir, err: err instanceof Error ? err.message : String(err) }, "could not delete a browser's home folder");
  }
}
