/**
 * A project whose `@playwright/test` is a stand-in: a script that writes down
 * how it was started and then does what the test tells it to, such as
 * writing a given results file. What PixelCheck does around the runner is
 * tested with it, without a browser; the real runner is covered by
 * tests/integration/test-runner.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const FAKE_CLI = `
const fs = require("node:fs");
const path = require("node:path");
const plan = JSON.parse(fs.readFileSync(path.join(__dirname, "plan.json"), "utf8"));
fs.writeFileSync(path.join(__dirname, "started.json"), JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), env: process.env, execArgv: process.execArgv, pid: process.pid,
}));
if (plan.print) console.log(plan.print);
const output = process.argv.find((a) => a.startsWith("--output="))?.slice("--output=".length) ?? "";
const results = plan.results?.replaceAll("{output}", JSON.stringify(output).slice(1, -1));
if (results !== undefined) fs.writeFileSync(process.env.PLAYWRIGHT_JSON_OUTPUT_FILE, results);
if (plan.report) {
  fs.mkdirSync(process.env.PLAYWRIGHT_HTML_OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.PLAYWRIGHT_HTML_OUTPUT_DIR, "index.html"), "<html></html>");
}
if (plan.hang) setInterval(() => {}, 1000);
else process.exit(plan.exitCode ?? 0);
`;

export interface Plan {
  /** What it writes; `{output}` in it becomes the folder it was given for traces and pictures. */
  results?: string;
  report?: boolean;
  exitCode?: number;
  print?: string;
  hang?: boolean;
}

export interface Started {
  args: string[];
  cwd: string;
  env: Record<string, string>;
  execArgv: string[];
  pid: number;
}

export interface FakeProject {
  dir: string;
  /** What the stand-in does from now on. */
  plan(plan: Plan): void;
  /** How it was started last, or null when it was not. */
  started(): Started | null;
  write(file: string, text: string): void;
  remove(): void;
}

export function writeFile(dir: string, file: string, text: string): void {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

export function fakeProject(files: Record<string, string> = { "tests/e2e/a.spec.ts": "" }): FakeProject {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "test-runner-")));
  const copy = path.join(dir, "node_modules", "@playwright", "test");
  writeFile(copy, "package.json", JSON.stringify({ name: "@playwright/test", version: "9.9.9", bin: { playwright: "cli.js" } }));
  writeFile(copy, "cli.js", FAKE_CLI);
  const project: FakeProject = {
    dir,
    plan: (plan) => writeFile(copy, "plan.json", JSON.stringify(plan)),
    started: () => {
      const file = path.join(copy, "started.json");
      return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Started) : null;
    },
    write: (file, text) => writeFile(dir, file, text),
    remove: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
  for (const [file, text] of Object.entries(files)) project.write(file, text);
  project.plan({});
  return project;
}

export type Outcome = "passed" | "failed" | "flaky" | "skipped" | "not run";

export interface ReportedTest {
  title: string;
  outcome: Outcome;
  file?: string;
  line?: number;
  error?: string;
  /** Where the failure is, when it is not on the test's own line. */
  at?: { file: string; line: number };
  attachments?: Array<{ name: string; path: string }>;
  project?: string;
  /** Names of the groups around it. */
  groups?: string[];
}

const STATUS = { passed: "expected", failed: "unexpected", flaky: "flaky", skipped: "skipped", "not run": "skipped" } as const;

function attempts(test: ReportedTest): unknown[] {
  const failed = {
    status: "failed",
    error: { message: test.error ?? "Error: it broke" },
    errors: [{ message: `${test.error ?? "Error: it broke"}\n\n> 1 | code\n\n    at file.ts:1:1` }],
    errorLocation: test.at,
    attachments: test.attachments ?? [],
  };
  const passed = { status: "passed", errors: [], attachments: [] };
  if (test.outcome === "passed") return [passed];
  if (test.outcome === "failed") return [failed];
  if (test.outcome === "flaky") return [failed, passed];
  return test.outcome === "skipped" ? [{ ...passed, status: "skipped" }] : [];
}

/** A `results.json` as Playwright writes it. */
export function resultsJson(rootDir: string, tests: ReportedTest[], errors: string[] = []): string {
  const stats = { startTime: "2026-01-01T00:00:00.000Z", duration: 1234.5, expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
  const suites = tests.map((test) => {
    stats[STATUS[test.outcome]]++;
    const file = test.file ?? "a.spec.ts";
    const spec = {
      title: test.title,
      file,
      line: test.line ?? 3,
      tests: [
        {
          expectedStatus: test.outcome === "skipped" ? "skipped" : "passed",
          projectName: test.project ?? "",
          status: STATUS[test.outcome],
          results: attempts(test),
        },
      ],
    };
    type Suite = { title: string; file: string; specs: unknown[]; suites?: Suite[] };
    const inner = [...(test.groups ?? [])].reverse().reduce<Suite | null>(
      (child, title) => ({ title, file, specs: child ? [] : [spec], ...(child ? { suites: [child] } : {}) }),
      null,
    );
    return inner ? { title: file, file, specs: [], suites: [inner] } : { title: file, file, specs: [spec] };
  });
  return JSON.stringify({ config: { rootDir }, suites, errors: errors.map((message) => ({ message })), stats });
}
