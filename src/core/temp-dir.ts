/**
 * Temporary folders that are cleaned up even when their process is killed.
 *
 * A process that is killed outright runs none of its own clean-up, so its
 * folders stayed behind: a browser profile with the cookies of the sites
 * visited, a download, a benchmark's output, and the two folders Playwright
 * makes for every browser. Each folder now holds a small record of the
 * process that owns it, and later processes delete the folders whose owner
 * is gone: the MCP server when it starts, and any process the first time it
 * makes such a folder.
 *
 * A folder is only ever deleted when its name starts with one of
 * {@link TEMP_DIR_PREFIXES}, it is a real folder of this user (not a link),
 * it holds a readable record, and that record's owner is certainly gone
 * (process-identity.ts). A folder without a record is never touched: other
 * programs on the machine use Playwright too. The one exception is a folder
 * named {@link DELETING_PREFIX}, which only {@link remove} makes.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { getLogger } from "./logger.js";
import { commandLines, ownIdentity, stillRunning, type ProcessIdentity } from "./process-identity.js";

const log = getLogger("temp-dir");

/** The record inside each folder. */
export const OWNER_FILE = ".pixelcheck-owner.json";

/** Folders a browser writes to for as long as it runs, and names on its command line. */
const PROFILE_PREFIXES = [
  "pixelcheck-profile-",
  "pixelcheck-session-",
  "pixelcheck-home-",
  "playwright_chromiumdev_profile-",
  "playwright_firefoxdev_profile-",
  "playwright_webkitdev_profile-",
] as const;

/** How the names of these folders start. */
export const TEMP_DIR_PREFIXES: readonly string[] = [
  ...PROFILE_PREFIXES,
  "playwright-artifacts-",
  "pixelcheck-download-",
  "pixelcheck-recording-",
  ".benchmark-tmp-",
];

/**
 * What a folder is renamed to before its record is deleted. A process can be
 * killed between deleting the record and deleting the folder; under its old
 * name the folder would then be one that nobody may touch.
 */
const DELETING_PREFIX = "pixelcheck-deleting-";

/** The same retries as every other deletion of a browser profile. */
const REMOVE_OPTIONS: fs.RmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };

const RENAME_TRIES = 3;
const RENAME_AGAIN_MS = 50;

/** How long after a sweep a folder that was still in use is looked at again. */
const LOOK_AGAIN_MS = 3_000;

function writeOwner(dir: string): void {
  fs.writeFileSync(path.join(dir, OWNER_FILE), JSON.stringify(ownIdentity()), { mode: 0o600 });
}

/**
 * Make a new, empty temporary folder that only this user can open, whose
 * name starts with `prefix` (one of {@link TEMP_DIR_PREFIXES}). The caller
 * deletes it when done; if this process is killed first, a later one does.
 */
export function createOwnedTempDir(prefix: string, parent: string = os.tmpdir()): string {
  sweepOnce(parent);
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  writeOwner(dir);
  return dir;
}

function isPlaywrightDir(dir: unknown): dir is string {
  return typeof dir === "string" && /^playwright[-_]/.test(path.basename(dir));
}

/** The folders Playwright made for the browsers this process launched. */
const browserDirs = new Set<string>();

/** The ones of them that are still there: a browser's that is open, or that was killed while it wrote. */
export function browserTempDirs(): string[] {
  for (const dir of browserDirs) if (!fs.existsSync(dir)) browserDirs.delete(dir);
  return [...browserDirs];
}

/**
 * Record this process as the owner of the two temporary folders Playwright
 * made for a browser it just launched, or of the one it made for a browser
 * launched with a profile folder of its own.
 *
 * Playwright has no public way to name them, so they are read from the
 * browser object. A version that keeps them elsewhere only means that they
 * are not recorded, and so never deleted here.
 */
export function markBrowserTempDirs(launched: unknown): void {
  try {
    const connection = (launched as { _connection?: { toImpl?: (o: unknown) => unknown } } | null)?._connection;
    const impl = connection?.toImpl?.(launched) as
      | { _browser?: unknown; _userDataDirForTest?: unknown; options?: { artifactsDir?: unknown } }
      | undefined;
    // A launch with a profile folder returns the context; its browser has the folders.
    const browser = (impl?._browser ?? impl) as typeof impl;
    const dirs = [browser?._userDataDirForTest, browser?.options?.artifactsDir].filter(isPlaywrightDir);
    browserTempDirs();
    for (const dir of dirs) {
      browserDirs.add(dir);
      writeOwner(dir);
    }
    for (const parent of new Set(dirs.map((d) => path.dirname(d)))) sweepOnce(parent);
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : String(err) }, "could not record the browser's folders");
  }
}

async function readOwner(dir: string): Promise<ProcessIdentity | null> {
  try {
    const raw = JSON.parse(await fs.promises.readFile(path.join(dir, OWNER_FILE), "utf-8")) as Partial<ProcessIdentity>;
    if (typeof raw.pid !== "number" || (raw.start !== null && typeof raw.start !== "string")) return null;
    return { pid: raw.pid, start: raw.start };
  } catch {
    return null;
  }
}

/** The folders in `parent` whose owner is certainly gone. */
async function abandonedIn(parent: string): Promise<string[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(parent);
  } catch {
    return [];
  }
  const uid = process.getuid?.();
  const running = new Map<string, Awaited<ReturnType<typeof stillRunning>>>();
  const found: string[] = [];
  for (const name of names) {
    const deleting = name.startsWith(DELETING_PREFIX);
    if (!deleting && !TEMP_DIR_PREFIXES.some((p) => name.startsWith(p))) continue;
    const dir = path.join(parent, name);
    const st = await fs.promises.lstat(dir).catch(() => null);
    if (!st?.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
    if (deleting) {
      found.push(dir);
      continue;
    }
    const owner = await readOwner(dir);
    if (!owner) continue;
    const key = `${owner.pid} ${owner.start}`;
    const state = running.get(key) ?? (await stillRunning(owner));
    running.set(key, state);
    if (state === "no") found.push(dir);
  }
  return found;
}

/** Rename `from`, with a few tries: Windows refuses while a file in it is open, which mostly is for a moment. */
async function renamed(from: string, to: string): Promise<boolean> {
  for (let tries = RENAME_TRIES; tries > 0; tries--) {
    try {
      await fs.promises.rename(from, to);
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, RENAME_AGAIN_MS));
    }
  }
  return false;
}

/** Delete what is in `dir`, all but its record. */
async function emptyButRecord(dir: string): Promise<void> {
  const names = await fs.promises.readdir(dir).catch(() => []);
  for (const name of names) if (name !== OWNER_FILE) await fs.promises.rm(path.join(dir, name), REMOVE_OPTIONS);
}

/**
 * Delete `dir`, in which only its record is left, under its own name. When
 * the folder does not go, it gets its record back. Killed between the two, it
 * is an empty folder that stays.
 */
async function removeWithRecord(dir: string): Promise<void> {
  const record = path.join(dir, OWNER_FILE);
  const owner = await fs.promises.readFile(record).catch(() => null);
  try {
    await fs.promises.rm(dir, REMOVE_OPTIONS);
  } catch (err) {
    if (owner) await fs.promises.writeFile(record, owner, { mode: 0o600 }).catch(() => undefined);
    throw err;
  }
}

/**
 * Delete `dir`. A deletion cut short at any moment is taken up again by a
 * later process: the folder has its record, or the name that needs none.
 */
async function remove(dir: string): Promise<boolean> {
  try {
    let target = dir;
    const name = path.basename(dir);
    if (!name.startsWith(DELETING_PREFIX)) {
      const deleting = path.join(path.dirname(dir), DELETING_PREFIX + name);
      if (await renamed(dir, deleting)) target = deleting;
      else {
        // Under its own name it needs its record until nothing else is in it.
        await emptyButRecord(dir);
        if (await renamed(dir, deleting)) target = deleting;
        else {
          await removeWithRecord(dir);
          return true;
        }
      }
    }
    await fs.promises.rm(target, REMOVE_OPTIONS);
    return true;
  } catch (err) {
    log.debug({ dir, err: err instanceof Error ? err.message : String(err) }, "could not delete an abandoned folder");
    return false;
  }
}

export interface SweepResult {
  /** The folders deleted. */
  removed: string[];
  /**
   * Browser profiles whose owner is gone while a process still names them.
   * A browser outlives its killed owner for a moment, and would write its
   * profile again after it was deleted.
   */
  inUse: string[];
}

/** Delete the folders in `parents` whose owner is gone. Never throws. */
export async function sweepAbandonedTempDirs(parents: readonly string[]): Promise<SweepResult> {
  const result: SweepResult = { removed: [], inUse: [] };
  const dirs = (await Promise.all([...new Set(parents)].map(abandonedIn))).flat();
  if (dirs.length === 0) return result;
  const isProfile = (dir: string) => PROFILE_PREFIXES.some((p) => path.basename(dir).startsWith(p));
  const lines = dirs.some(isProfile) ? await commandLines() : [];
  for (const dir of dirs) {
    // Windows cannot list them, and refuses to delete a file that is open.
    const name = path.basename(dir);
    if (isProfile(dir) && lines?.some((l) => l.includes(name))) result.inUse.push(dir);
    else if (await remove(dir)) result.removed.push(dir);
  }
  if (result.removed.length > 0) {
    log.info({ count: result.removed.length }, "deleted temporary folders left by a process that is gone");
  }
  return result;
}

const swept = new Set<string>();

/**
 * Sweep `parent` in the background, once in this process, and look again a
 * moment later at what was still in use.
 */
export function sweepOnce(parent: string): void {
  if (swept.has(parent)) return;
  swept.add(parent);
  void sweepAbandonedTempDirs([parent]).then(({ inUse }) => {
    if (inUse.length === 0) return;
    setTimeout(() => void sweepAbandonedTempDirs([parent]), LOOK_AGAIN_MS).unref();
  });
}

/**
 * What a server does when it starts: delete, in the background, the folders
 * killed processes left in the places PixelCheck makes them (a benchmark
 * makes its own in the folder it is run from).
 */
export function sweepAtStart(): void {
  sweepOnce(os.tmpdir());
  try {
    sweepOnce(process.cwd());
  } catch {
    // The folder this process was started in is gone.
  }
}
