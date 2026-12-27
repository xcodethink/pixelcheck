/**
 * The browser a test run is asked to use: whether it is there, and what
 * Playwright is told.
 *
 * A project's configuration decides how its tests run, and that holds for
 * its browsers too. When it has `projects`, a named browser chooses among
 * them and changes none; Playwright's own `--browser` only works without.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { browsersRoot } from "../browser-install.js";
import { BROWSER_TITLE, OTHER_BROWSERS, type BrowserName, type OtherBrowser } from "../browser/browser-name.js";
import type { ProjectBrowser } from "./progress-reporter.js";
import { coreOf, type PlaywrightCopy } from "./resolve-playwright.js";

/** What to run to get a browser that is not there, for the copy of Playwright that looks for it. */
export function installAdvice(playwright: PlaywrightCopy, browser: OtherBrowser | "chromium" | "chromium-headless-shell" | null): string {
  const other = OTHER_BROWSERS.find((name) => name === browser);
  if (playwright.from === "project") {
    return `This project uses its own Playwright ${playwright.version}: run \`npx playwright install${other ? ` ${other}` : ""}\` in it.`;
  }
  if (browser === "chromium-headless-shell") return "Run `pixelcheck install`.";
  if (browser !== null) return `Run \`pixelcheck install ${browser}\`.`;
  return `Run \`npx playwright@${playwright.version} install\`.`;
}

/** The browser a path Playwright looked for belongs to; null when it does not tell. */
export function browserAt(executable: string): Parameters<typeof installAdvice>[1] {
  if (executable.includes("headless_shell")) return "chromium-headless-shell";
  const folder = /[\\/](chromium|firefox|webkit)(?:_\w+)?-\d+(?:[\\/]|$)/.exec(executable)?.[1];
  return (folder as BrowserName | undefined) ?? null;
}

/**
 * Whether `copy` has no build of `browser` here. It reads which build that
 * is from the list that comes with the copy, because starting Playwright to
 * ask takes longer than the answer is worth. When there is no such list,
 * the run finds out.
 */
function isMissing(copy: PlaywrightCopy, browser: OtherBrowser, projectDir: string): boolean {
  const core = coreOf(copy);
  type Build = { name: string; revision: string; revisionOverrides?: Record<string, string> };
  let build: Build | undefined;
  try {
    const list = JSON.parse(fs.readFileSync(path.join(core!, "browsers.json"), "utf8")) as { browsers: Build[] };
    build = list.browsers.find((b) => b.name === browser);
  } catch {
    return false;
  }
  if (!build) return false;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH === "0" ? path.join(core!, ".local-browsers") : path.resolve(projectDir, browsersRoot());
  // A system that has a build of its own has its name in the folder's.
  const revisions = [build.revision, ...Object.values(build.revisionOverrides ?? {})].join("|");
  const folder = new RegExp(`^${browser}(_\\w+)?-(${revisions})$`);
  try {
    return !fs.readdirSync(root).some((name) => folder.test(name) && fs.existsSync(path.join(root, name, "INSTALLATION_COMPLETE")));
  } catch {
    return true;
  }
}

/** Why the tests cannot run in `browser`, or null when it is there. Chromium is left to the run, which has two kinds of it. */
export function missingBrowser(copy: PlaywrightCopy, browser: BrowserName, projectDir: string): string | null {
  if (browser === "chromium" || !isMissing(copy, browser, projectDir)) return null;
  return `${BROWSER_TITLE[browser]} is not installed. ${installAdvice(copy, browser)}`;
}

/** What a project without a configuration has. */
export const NO_PROJECTS: readonly ProjectBrowser[] = [{ name: "", browser: "chromium" }];

/**
 * What Playwright is told so that the tests run in `browser`, given the
 * projects of the configuration (null when they are not known). Null when
 * the configuration has projects and none uses it.
 */
export function projectsIn(browser: BrowserName, projects: readonly ProjectBrowser[] | null): string[] | null {
  const wanted = projects?.filter((p) => p.browser === browser);
  // Told nothing when it needs nothing: naming a browser also gives the
  // baseline images other names.
  if (projects && wanted?.length === projects.length) return [];
  if (!projects || (projects.length === 1 && projects[0]!.name === "")) return [`--browser=${browser}`];
  return wanted!.length === 0 ? null : wanted!.map((p) => `--project=${p.name}`);
}

/** Said when {@link projectsIn} has nothing to run. */
export function noProjectIn(browser: BrowserName, projects: readonly ProjectBrowser[]): string {
  const list = projects.map((p) => `${p.name} (${BROWSER_TITLE[p.browser as BrowserName] ?? p.browser})`).join(", ");
  return (
    `This project's Playwright configuration names its browsers itself, and none of its projects uses ${BROWSER_TITLE[browser]}: ${list}. ` +
    `Add a project with \`browserName: "${browser}"\` to it, or leave out the browser.`
  );
}
