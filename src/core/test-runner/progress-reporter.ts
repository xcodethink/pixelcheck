/**
 * A reporter Playwright runs next to its own: it writes a line of JSON for
 * each test that has its outcome, so that PixelCheck can say how far a run is
 * (progress.ts reads them). It prints nothing, and changes nothing.
 *
 * It runs in the process of the tests, with whichever version of Playwright
 * the project has, so it uses only what every version gives a reporter and
 * imports nothing of PixelCheck.
 */
import * as fs from "node:fs";

/** The variable that names the file to write to. */
export const PROGRESS_FILE_VARIABLE = "PIXELCHECK_TEST_PROGRESS";

/** Set to have it list where the tests are as well. */
export const PLACES_VARIABLE = "PIXELCHECK_TEST_PLACES";

/** Where a test starts, or a group of them, which has no title here. */
export interface TestPlace {
  file: string;
  line: number;
  column: number;
  /** The names of its groups and its own. */
  title: string | null;
}

/** A project of the configuration. One without projects has a single one, whose name is empty. */
export interface ProjectBrowser {
  name: string;
  browser: string;
}

export type ProgressLine =
  | { total: number; projects: ProjectBrowser[]; places?: TestPlace[] }
  | { outcome: string; project: string; file: string; line: number; titles: string[]; error: string | null };

/** The parts of Playwright's reporter interface used here. */
interface Project {
  name?: string;
  /** A device of Playwright's list names its browser as `defaultBrowserType`. */
  use?: { browserName?: string; defaultBrowserType?: string };
}
type Location = Omit<TestPlace, "title">;
interface Suite {
  type?: string;
  location?: Location;
  parent?: Suite;
}
interface ListedTest {
  location: Location;
  parent?: Suite;
  titlePath(): string[];
}
interface TestCase {
  retries: number;
  location: { file: string; line: number };
  /** `["", project, file, ...groups, title]` */
  titlePath(): string[];
  outcome(): "expected" | "unexpected" | "flaky" | "skipped";
}
interface TestResult {
  retry: number;
  status: string;
  error?: { message?: string };
}

/** Each group of `tests` before the first test in it. */
function placesOf(tests: ListedTest[]): TestPlace[] {
  const groups = new Set<Suite>();
  return tests.flatMap((test) => {
    const around: TestPlace[] = [];
    for (let suite = test.parent; suite; suite = suite.parent) {
      if (suite.type !== "describe" || !suite.location || groups.has(suite)) continue;
      groups.add(suite);
      around.unshift({ ...suite.location, title: null });
    }
    return [...around, { ...test.location, title: test.titlePath().slice(3).join(" › ") }];
  });
}

export default class ProgressReporter {
  private readonly file = process.env[PROGRESS_FILE_VARIABLE];

  /** One that prints nothing: Playwright then leaves the output to the others. */
  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: { projects: Project[] }, suite: { allTests(): unknown[] }): void {
    const tests = suite.allTests();
    const projects = config.projects.map(({ name = "", use }) => ({
      name,
      browser: use?.browserName ?? use?.defaultBrowserType ?? "chromium",
    }));
    const places = process.env[PLACES_VARIABLE] ? { places: placesOf(tests as ListedTest[]) } : {};
    this.write({ total: tests.length, projects, ...places });
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    // It ended because the run did: that says nothing about it.
    if (result.status === "interrupted") return;
    const outcome = test.outcome();
    // It is run again, so this is not its outcome yet.
    if (outcome === "unexpected" && result.retry < test.retries) return;
    const [, project = "", , ...titles] = test.titlePath();
    this.write({ outcome, project, file: test.location.file, line: test.location.line, titles, error: result.error?.message ?? null });
  }

  private write(line: ProgressLine): void {
    if (!this.file) return;
    try {
      fs.appendFileSync(this.file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {
      // How far a run is matters less than the run.
    }
  }
}
