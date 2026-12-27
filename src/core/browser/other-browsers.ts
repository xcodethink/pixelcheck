/**
 * Starting a browser other than Chromium.
 *
 * It is the build that the bundled Playwright drives, and a call does not
 * download it: `pixelcheck install <name>` does. One that is missing is said
 * at once, with that command.
 *
 * They keep files for all their profiles in the user's own folders, whatever
 * profile they are started with, so each gets a home folder of its own that
 * is deleted when it has ended. A process that is killed leaves the
 * folder to the next one (temp-dir.ts).
 */
import type { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as playwright from "playwright";
import type { BrowserType, LaunchOptions } from "playwright";

import { browsersRoot, launchWithBrowserAutoInstall, runPlaywrightInstall, type HealResult } from "../browser-install.js";
import { settlesWithin } from "../call-scope.js";
import { deleteAtExit, keepAtExit } from "../delete-at-exit.js";
import { getLogger } from "../logger.js";
import { currentNetGuard } from "../net-guard/scope.js";
import { createOwnedTempDir } from "../temp-dir.js";
import { pidInUse } from "../process-identity.js";
import { BROWSER_TITLE, type OtherBrowser } from "./browser-name.js";
import { launchedPid } from "./close-on-cancel.js";

const log = getLogger("browser.other");

export interface FoundBrowser {
  /** Where its executable is, or would be. */
  executablePath: string;
  present: boolean;
}

/** Look for the browser where Playwright's browsers are. Null when Playwright has no build of it for this system. */
export function findBrowser(name: OtherBrowser): FoundBrowser | null {
  // Playwright settles on a folder when it is loaded; `browsersRoot` follows
  // a setting that came later.
  const own = playwright[name].executablePath();
  if (!own) return null;
  const inRoot = new RegExp(`^.*[\\\\/](${name}[^\\\\/]*-\\d+[\\\\/].+)$`).exec(own)?.[1];
  const executablePath = inRoot ? path.join(browsersRoot(), inRoot) : own;
  return { executablePath, present: fs.existsSync(executablePath) };
}

/** Said in place of a page when the browser is not there. */
export function notInstalled(name: OtherBrowser): string {
  return (
    `${BROWSER_TITLE[name]} is not installed. Run \`pixelcheck install ${name}\` in a terminal, then retry, ` +
    "or leave out `browser` to use Chromium."
  );
}

/** Download the browser, for `pixelcheck install`. */
export function installOtherBrowser(name: OtherBrowser, opts: { onProgress?: (line: string) => void } = {}): HealResult {
  const title = BROWSER_TITLE[name];
  const before = findBrowser(name);
  if (!before) return { status: "unsupported", message: `Playwright has no build of ${title} for this system.` };
  try {
    opts.onProgress?.(`Installing ${title} with the bundled Playwright ...`);
    // Also when it is there: one whose download stopped part-way is completed.
    runPlaywrightInstall(name);
  } catch (err) {
    return { status: "error", message: `${title} could not be installed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const after = findBrowser(name);
  if (!after?.present) {
    const why = process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD
      ? "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD is set, which keeps Playwright from downloading it. Unset it, then retry."
      : `nothing is at ${before.executablePath}.`;
    return { status: "error", message: `${title} is not installed: ${why}` };
  }
  if (before.present) return { status: "already-present", message: `${title} is already installed.` };
  return { status: "installed", message: `${title} installed at ${after.executablePath}` };
}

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

function newHome(): string {
  const dir = createOwnedTempDir("pixelcheck-home-");
  deleteAtExit(dir);
  if (process.platform === "darwin") {
    for (const folder of MAC_HOME_FOLDERS) fs.mkdirSync(path.join(dir, folder), { recursive: true, mode: 0o700 });
  }
  return dir;
}

/** The environment of a browser whose home folder is `home`. */
function environmentIn(home: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, CFFIXED_USER_HOME: home };
  // Set, they would lead back out of it.
  for (const name of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) delete env[name];
  if (process.platform === "linux") {
    // The user's own fonts, and the permission to open a window, stay where they are.
    env.XDG_DATA_HOME ??= path.join(os.homedir(), ".local", "share");
    env.XAUTHORITY ??= path.join(os.homedir(), ".Xauthority");
  }
  return env;
}

async function deleteHome(dir: string): Promise<void> {
  try {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 20 });
    keepAtExit(dir);
  } catch (err) {
    // Still written to: deleted at exit, or by the next process.
    log.debug({ dir, err: err instanceof Error ? err.message : String(err) }, "could not delete a browser's home folder");
  }
}

/** The browser's main process as Playwright keeps it, which has no public way to tell it. */
function childOf(launched: object): Partial<ChildProcess> | undefined {
  type Impl = { _browser?: Impl; options?: { browserProcess?: { process?: Partial<ChildProcess> } } };
  const impl = (launched as { _connection?: { toImpl?: (o: unknown) => Impl | undefined } })._connection?.toImpl?.(launched);
  // A launch with a profile folder returns the context.
  return (impl?._browser ?? impl)?.options?.browserProcess?.process;
}

/** The pid of that process, from Playwright or found by `marker`, a part of its command line. */
export async function browserProcess(launched: object, marker: string | undefined): Promise<number | null> {
  const pid = childOf(launched)?.pid;
  if (typeof pid === "number") return pid;
  return marker === undefined ? null : launchedPid(marker);
}

/** Playwright starts a browser as the leader of a process group, which its other processes are in. Windows has none. */
const groupOf = (pid: number): number => (process.platform === "win32" ? pid : -pid);

/** How long a browser that has said it is gone gets to end. It takes about 0.3 s. */
const ENDED_LIMIT_MS = 5_000;

/** Whether all processes of the browser have ended, waiting for them for a while. */
async function hasEnded(pid: number): Promise<boolean> {
  const until = Date.now() + ENDED_LIMIT_MS;
  while (pidInUse(groupOf(pid))) {
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

function killNow(pid: number): void {
  try {
    process.kill(groupOf(pid), "SIGKILL");
  } catch {
    // It has ended.
  }
}

/** What deletes the home folder of each browser that has one. */
const homes = new WeakMap<object, () => Promise<void>>();

/**
 * Resolves when `launched`, which was closed or killed, has ended and its
 * home folder is deleted. At once for a browser without one. Never rejects.
 */
export async function homeCleared(launched: object): Promise<void> {
  await homes.get(launched)?.();
}

/**
 * Firefox ends when the process that started it is gone, but gives a page
 * that is stuck a minute first. These make it end within about two seconds.
 */
const ENDS_SOON = {
  "dom.ipc.tabs.shutdownTimeoutSecs": 1,
  "toolkit.shutdown.fastShutdownStage": 1,
  "toolkit.asyncshutdown.crash_timeout": 2_000,
};

/** WebRTC and WebTransport send UDP, which goes past the network guard's proxy. */
const NO_UDP = { "media.peerconnection.enabled": false, "network.webtransport.enabled": false };
const WEBKIT_NO_UDP = `--webkit-settings=${JSON.stringify({ PeerConnectionEnabled: false, WebTransportEnabled: false })}`;

/** What `name` is told when it starts, in the way each browser takes it. */
function settingsOf(name: OtherBrowser): { args: string[]; firefoxUserPrefs?: LaunchOptions["firefoxUserPrefs"] } {
  const guarded = currentNetGuard() !== undefined;
  if (name === "webkit") return { args: guarded ? [WEBKIT_NO_UDP] : [] };
  return { args: [], firefoxUserPrefs: { ...ENDS_SOON, ...(guarded ? NO_UDP : {}) } };
}

/**
 * Start the browser `name`. `launch` is given Playwright's type for it and
 * `options` completed with what this browser needs, and calls the type's own
 * launch. Inside a tool call it ends with the call, as Chromium does.
 */
export async function launchOther<T extends playwright.Browser | playwright.BrowserContext>(
  name: OtherBrowser,
  options: LaunchOptions,
  launch: (type: BrowserType, options: LaunchOptions) => Promise<T>,
): Promise<T> {
  const found = findBrowser(name);
  if (!found?.present) throw new Error(notInstalled(name));
  const type = playwright[name];
  const home = newHome();
  const mark = `--pixelcheck-home=${path.basename(home)}`;
  const settings = settingsOf(name);
  let launched: T;
  try {
    launched = await launchWithBrowserAutoInstall(
      (args) =>
        launch(type, {
          ...options,
          ...settings,
          args: [...args, ...settings.args, mark],
          env: environmentIn(home),
          // Playwright's own look for it also checks that the system has the
          // libraries it needs, and says which are missing.
          ...(found.executablePath === type.executablePath() ? {} : { executablePath: found.executablePath }),
        }),
      { browser: name },
    );
  } catch (err) {
    await deleteHome(home);
    throw err;
  }
  let deleting: Promise<void> | undefined;
  let ended = false;
  const pid = browserProcess(launched, mark);
  const child = childOf(launched);
  const closed = new Promise<unknown>((resolve) => (child?.once ? child.once("close", resolve) : resolve(undefined)));
  // Firefox says that it is gone first and then writes its settings: deleted
  // before the browser has ended, the folder would be made again. WebKit's
  // network process is not in the browser's group. It ends a moment after it,
  // but only 5 s later when its folder is gone, and holds up the close.
  const clear = async (): Promise<void> => {
    const known = await pid;
    if (known !== null && !(await hasEnded(known))) return;
    ended = true;
    await settlesWithin(closed, ENDED_LIMIT_MS);
    await deleteHome(home);
  };
  homes.set(launched, () => (deleting ??= clear()));
  // A Browser says "disconnected" when it goes; a persistent context says "close".
  const gone = "newContext" in launched ? "disconnected" : "close";
  (launched as unknown as NodeJS.EventEmitter).once(gone, () => void homeCleared(launched));
  // When this process ends with the browser still open.
  const open = await pid;
  if (open !== null && !ended) {
    deleteAtExit(home, () => {
      if (!ended) killNow(open);
    });
  }
  return launched;
}
