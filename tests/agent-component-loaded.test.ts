/**
 * `runDoctor` loads the natural-language component. A test that is the first
 * to run it spends its time limit on that, and fails on a slow machine. See
 * tests/helpers/agent-component-loaded.ts.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const TESTS = path.dirname(fileURLToPath(import.meta.url));
const LOADS_IT = /\brunDoctor\(/;
const HELPER = 'import "./helpers/agent-component-loaded.js";';

it("the component is loaded before the first test in every file that runs doctor", () => {
  const files = fs.readdirSync(TESTS).filter((name) => name.endsWith(".test.ts") && name !== path.basename(fileURLToPath(import.meta.url)));
  const loading = files.filter((name) => LOADS_IT.test(fs.readFileSync(path.join(TESTS, name), "utf8")));
  expect(loading).toContain("doctor.test.ts");
  expect(loading.filter((name) => !fs.readFileSync(path.join(TESTS, name), "utf8").includes(HELPER))).toEqual([]);
});
