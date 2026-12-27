/**
 * The folders of the browsers a test run starts.
 *
 * Firefox and WebKit each get a home folder of their own, as browser-home.ts
 * describes; the tests and the web server keep the user's.
 *
 * Playwright makes two folders for every browser in the temporary folder,
 * and deletes them when it closes the browser, not when that had to be
 * killed with the run. So each is written down when it is made, to be
 * deleted then, and gets a record of its owner: when PixelCheck is killed as
 * well, a later process deletes it (temp-dir.ts).
 *
 * Whatever its version, Playwright makes them with `fs.promises.mkdtemp`,
 * starts every browser with `child_process.spawn`, and names its program by
 * the folder of the build, `firefox-1589`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { deleteHome, homeRules } from "../browser/browser-home.js";
import { ownIdentity } from "../process-identity.js";
import { OWNER_FILE } from "../temp-dir.js";

/** In `root`: a line for each folder that Playwright made. */
const LIST_FILE = "playwright.txt";

const PLAYWRIGHT_FOLDER = /^playwright(_\w+dev_profile|-artifacts)-\w+$/;

/**
 * What the process of the run loads first, as source code. `root` holds the
 * home folders; {@link deleteFolders} deletes it.
 *
 * A browser whose environment has another `HOME` than its starter's got it
 * from the project, and keeps it.
 */
export function folderSource(root: string): string {
  return `
import childProcess from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, promises, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const root = ${JSON.stringify(root)};
const rules = ${JSON.stringify(homeRules())};
const mkdtemp = promises.mkdtemp;
promises.mkdtemp = async function (...args) {
  const dir = await mkdtemp.apply(this, args);
  if (${PLAYWRIGHT_FOLDER}.test(basename(String(dir)))) {
    appendFileSync(join(root, "${LIST_FILE}"), dir + "\\n");
    writeFileSync(join(dir, "${OWNER_FILE}"), ${JSON.stringify(JSON.stringify(ownIdentity()))}, { mode: 0o600 });
  }
  return dir;
};
const spawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  const given = options?.env;
  if (!given || given.HOME !== process.env.HOME || !/[\\\\/](?:firefox|webkit)(?:_\\w+)?-\\d+[\\\\/]/.test(command)) {
    return spawn.apply(this, arguments);
  }
  const home = mkdtempSync(join(root, "home-"));
  for (const folder of rules.folders) mkdirSync(join(home, folder), { recursive: true, mode: 0o700 });
  const env = { ...rules.defaults, ...given };
  for (const name of rules.home) env[name] = home;
  for (const name of rules.unset) delete env[name];
  return spawn.call(this, command, args, { ...options, env });
};
`;
}

/** Delete `root`, and the folders of Playwright that are still there. After the run, when no browser of it is left. */
export async function deleteFolders(root: string): Promise<void> {
  const list = await fs.promises.readFile(path.join(root, LIST_FILE), "utf8").catch(() => "");
  for (const dir of list.split("\n")) {
    // The tests can write to the file too.
    if (path.isAbsolute(dir) && PLAYWRIGHT_FOLDER.test(path.basename(dir))) await deleteHome(dir);
  }
  await deleteHome(root);
}
