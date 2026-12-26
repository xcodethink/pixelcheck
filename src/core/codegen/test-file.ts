/**
 * The file a generated test is written to: a new test file of the project.
 *
 * What to call it is often decided by an AI that has just read a web page.
 * So the file can only be in the project, whatever its name leads to once
 * links are followed, only one that a test runner takes for a test, and it
 * replaces nothing unless the caller says so. It appears complete or not at
 * all.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { isInside, projectFolder, realOrGiven } from "../project-folder.js";

export interface TestFileTarget {
  /** From the project folder, or in full. Ends in `.spec.ts` or `.test.ts`. */
  file: string;
  /** Replace the file when it is there. */
  overwrite?: boolean;
  /** How the caller says so, for the message when it did not. */
  toReplace?: string;
}

export interface TestFile {
  path: string;
  /** From the project folder, with `/`. */
  shown: string;
  project: string;
}

export class TestFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestFileError";
  }
}

/** Folders whose content is not the project's own. */
const NO_PLACE_FOR_TESTS = new Set([".git", "node_modules"]);

/** What is at `p` itself, a link not followed; undefined for nothing, also below a file. */
function entryAt(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

/** The part of `p` that is there already, and the names after it. */
function partThere(p: string): { there: string; missing: string[] } {
  const missing: string[] = [];
  let there = p;
  while (!entryAt(there) && path.dirname(there) !== there) {
    missing.unshift(path.basename(there));
    there = path.dirname(there);
  }
  return { there, missing };
}

/** Check where a test is to be written. Throws a {@link TestFileError} that says what to change. */
export function checkTestFile({ file, overwrite, toReplace = "overwrite: true" }: TestFileTarget): TestFile {
  const refuse = (why: string): never => {
    throw new TestFileError(`${JSON.stringify(file)} cannot be used for the test: ${why}.`);
  };
  const project = projectFolder();
  if (project === undefined) {
    throw new TestFileError(
      `PixelCheck was started in ${realOrGiven(process.cwd())}, not in a project, so no test can be saved. Start it in the project's folder.`,
    );
  }
  if (!/[^\\/]\.(spec|test)\.ts$/.test(file) || /[\p{Cc}\p{Cf}]/u.test(file)) {
    return refuse('name a test file that ends in .spec.ts or .test.ts, such as "tests/e2e/checkout.spec.ts"');
  }
  const full = path.resolve(project, file);
  const outside = `it is not in ${project}, the only folder tests are saved in`;
  if (!isInside(project, full)) return refuse(outside);
  if (path.relative(project, full).split(path.sep).some((part) => NO_PLACE_FOR_TESTS.has(part.toLowerCase()))) {
    return refuse("that folder is not a place for tests of the project");
  }
  const there = entryAt(full);
  if (there?.isSymbolicLink()) return refuse("it is a link to another file. Give the file itself");
  // Where it will be once it is written: links in the part that is there are followed.
  const { there: base, missing } = partThere(full);
  if (!fs.existsSync(base) || !isInside(project, path.join(fs.realpathSync(base), ...missing))) return refuse(outside);
  if (missing.length > 0 && !fs.statSync(base).isDirectory()) return refuse(`${path.basename(base)} is a file, not a folder`);
  if (there && !there.isFile()) return refuse("it is there and is not a file");
  if (there && !overwrite) return refuse(`it is already there. Choose another name, or pass ${toReplace} to replace it`);
  return { path: full, shown: path.relative(project, full).split(path.sep).join("/"), project };
}

/** The title of a test nobody named: that of its file. */
export function testTitle(file: string): string {
  return file.replace(/^.*\/|\.\w+\.ts$/g, "");
}

function errorCode(err: unknown): unknown {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/** Write a test. The place is checked again: a run takes a while, and the page it was in cannot be trusted. */
export function writeTestFile(target: TestFileTarget, code: string): TestFile {
  fs.mkdirSync(path.dirname(checkTestFile(target).path), { recursive: true });
  const file = checkTestFile(target);
  const draft = path.join(path.dirname(file.path), `.${path.basename(file.path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.writeFileSync(draft, code, { flag: "wx" });
    if (target.overwrite) fs.renameSync(draft, file.path);
    else giveName(draft, file.path, () => void checkTestFile(target));
    return file;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

/** Give `draft` its name unless a file has it by now, which renaming would replace. */
function giveName(draft: string, name: string, checkAgain: () => void): void {
  try {
    fs.linkSync(draft, name);
  } catch (err) {
    checkAgain();
    // A disk that knows no hard links.
    if (errorCode(err) === "EEXIST") throw err;
    fs.renameSync(draft, name);
  }
}
