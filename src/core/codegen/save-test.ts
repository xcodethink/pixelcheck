/**
 * Save what an `act` call did as a Playwright test of the project
 * (`save_test`): the checks before the call runs, the writing after it, and
 * what the reply says about both.
 *
 * A test is written only for a call in which every step worked. A run that
 * failed half way, or a step nobody can say the outcome of, would give a
 * test that repeats the mistake.
 */
import { secretValues } from "../test-runner/secret-values.js";
import { NotWritableError, playwrightTest, type RecordedRun } from "./playwright-test.js";
import { checkTestFile, TestFileError, testTitle, writeTestFile, type TestFileTarget } from "./test-file.js";
import { TIMEOUT_MAYBE_APPLIED } from "../action-timeout.js";
import type { ActStep } from "../primitives/act.js";
import type { PageProblem } from "../block-page.js";
import type { TestVariable } from "./redact-values.js";

export interface SaveTest extends TestFileTarget {
  /** The title of the test. Default: the name of the file. */
  name?: string;
  /** The call goes on with a page that was open before it, so the test begins with its first step, a `goto`. */
  beginsWithStep?: boolean;
}

/** What became of `save_test`. */
export interface SavedTest {
  saved: boolean;
  /** From the project folder. */
  file: string;
  /** Why there is no file. */
  reason?: string;
  /** The environment variables to set before the test runs, each in place of a secret. */
  env?: TestVariable[];
  /** Why the test is marked `test.fixme`, and so is not run until someone finishes it. */
  fixme?: string[];
  notes?: string[];
}

const NAME_MAX_CHARS = 200;

/** Check a call's `save_test` before anything runs. Throws a {@link TestFileError} that says what to change. */
export function checkSaveTest(save: SaveTest, steps: readonly ActStep[]): void {
  if (save.beginsWithStep && steps[0]?.type !== "goto") {
    throw new TestFileError(
      "This call goes on with a page that is open already, and a test begins in an empty browser, so it could not get there. Nothing was run.\n" +
        "Go through the whole flow again in one call: pass `url`, or begin with a goto step, and `save_test`.",
    );
  }
  if (save.name !== undefined && (save.name.trim() === "" || save.name.length > NAME_MAX_CHARS)) {
    throw new TestFileError(`The name of the test must be 1 to ${NAME_MAX_CHARS} characters long.`);
  }
  checkTestFile(save);
}

/** What the call came to, as far as a test is concerned. */
export interface FinishedRun extends Omit<RecordedRun, "name" | "project" | "projectSecrets" | "end"> {
  /** Left out when the call did not get to its end. */
  end?: RecordedRun["end"];
  /** The steps' results: number, type and whether each worked. */
  results: ReadonlyArray<{ index: number; type: string; status: string; error_code?: string }>;
  problem?: PageProblem;
}

/** Another page than the site's own stands at the end of the run. */
const NOT_THE_SITE: Partial<Record<PageProblem["kind"], string>> = {
  captcha: "a CAPTCHA",
  bot_check: "a check of the browser",
  blocked: "a refusal",
  not_loaded: "one that did not load",
};

function whyNot({ results, problem }: FinishedRun): string | undefined {
  const failed = results.find((r) => r.status !== "ok");
  if (failed) {
    const what = failed.error_code === TIMEOUT_MAYBE_APPLIED ? "may or may not have worked" : "did not work";
    return `steps[${failed.index}] (${failed.type}) ${what}, and a test is saved only when every step did.`;
  }
  const instead = problem && NOT_THE_SITE[problem.kind];
  return instead && `The last page is ${instead}, not the site's own.`;
}

/** Write the test of a finished call. Never throws. */
export function saveTest(save: SaveTest, run: FinishedRun): SavedTest {
  let file = save.file;
  const not = (reason: string): SavedTest => ({ saved: false, file, reason });
  try {
    const target = checkTestFile(save);
    file = target.shown;
    const why = whyNot(run);
    if (why !== undefined) return not(why);
    if (!run.end) return not("The call did not succeed, and a test is saved only when it does.");
    const name = (save.name ?? testTitle(file)).replace(/\s+/g, " ").trim();
    const { code, env, fixme, notes } = playwrightTest({
      ...run,
      end: run.end,
      ...(save.beginsWithStep ? { url: undefined, waitFor: undefined } : {}),
      name,
      project: target.project,
      projectSecrets: secretValues(target.project),
    });
    writeTestFile(save, code);
    return {
      saved: true,
      file,
      ...(env.length > 0 ? { env: [...env] } : {}),
      ...(fixme.length > 0 ? { fixme } : {}),
      ...(notes.length > 0 ? { notes } : {}),
    };
  } catch (err) {
    if (err instanceof NotWritableError || err instanceof TestFileError) return not(err.message);
    return not(`The file could not be written (${String((err as NodeJS.ErrnoException).code ?? "unknown error")}).`);
  }
}

/** The same as a few lines after the result; null when no test was asked for. */
export function savedTestText({ saved_test: test }: { saved_test?: SavedTest }, { inSession }: { inSession: boolean }): string | null {
  if (!test) return null;
  if (!test.saved) return `The test was not saved: ${test.reason}`;
  const lines = [`The run was saved as a Playwright test: ${test.file}.`];
  if (test.fixme) lines.push("It is marked test.fixme, so it is not run until these are finished:", ...test.fixme.map((why) => `- ${why}`));
  if (test.env) lines.push("Set these environment variables before it runs. Their values are not in the file:", ...test.env.map((v) => `- ${v.name}: ${v.value}`));
  lines.push(...(test.notes ?? []));
  if (inSession) lines.push("It starts in an empty browser: what earlier calls did in this session, a sign-in too, is not part of it.");
  return lines.join("\n");
}
