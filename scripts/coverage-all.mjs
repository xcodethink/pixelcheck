/**
 * The coverage of the unit run and the browser suite together.
 *
 *   npm run test:coverage:all
 *
 * Runs both with coverage, one after the other, and merges what they
 * counted into one report in ./coverage. Needs a build and the browsers, and
 * takes ten minutes to an hour, so CI does not run it. Code that runs inside
 * a web page is not counted: coverage is taken in Node, and the browser suite
 * is what checks that code. A process a test starts (the CLI, an MCP server)
 * is not counted either.
 */
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const vitest = path.join(path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const REPORTS = ".vitest-reports";

function run(label, ...args) {
  console.log(`\n== ${label}`);
  return spawnSync(process.execPath, [vitest, "run", ...args], { stdio: "inherit" }).status ?? 1;
}

// One failed test would otherwise leave no report at all.
const COVERAGE = ["--coverage", "--coverage.reportOnFailure"];
const collect = (name) => [...COVERAGE, "--reporter=default", "--reporter=blob", `--outputFile.blob=${REPORTS}/${name}.json`];

// A few browser tests load a source file a second time through tsx, which
// compiles it to other code. Node's counts are by position in that code, so
// counted together the two copies show parts as tested that never ran. Those
// tests have "tsx" in their names; they still run with the browser suite.
const NOT_THROUGH_TSX = ["--testNamePattern", "^(?!.*tsx)"];

// A report of an earlier run would be merged in as well.
rmSync(REPORTS, { recursive: true, force: true });
const failed = [
  ["unit tests", run("unit tests", ...collect("unit"))],
  ["browser tests", run("browser tests", "--config", "vitest.integration.config.ts", ...NOT_THROUGH_TSX, ...collect("browser"))],
  ["merged report", run("merged report", ...COVERAGE, `--merge-reports=${REPORTS}`)],
].filter(([, status]) => status !== 0);

if (failed.length > 0) {
  console.error(`\nThe merged number may be too low: ${failed.map(([label]) => label).join(", ")} did not pass.`);
  process.exit(1);
}
