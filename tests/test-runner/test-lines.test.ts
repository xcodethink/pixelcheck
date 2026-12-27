/**
 * Which test a `file:line` means: the one the line is in, wherever in it the
 * line is. That a real Playwright is asked and then runs that test is in
 * tests/integration/mcp-run-tests.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readListed } from "../../src/core/test-runner/progress.js";
import ProgressReporter, { PLACES_VARIABLE, PROGRESS_FILE_VARIABLE } from "../../src/core/test-runner/progress-reporter.js";
import { lastLineOfCall, lineOfTest, noTestAt, type TestPlace } from "../../src/core/test-runner/test-lines.js";

const SOURCE = `import { test, expect } from "@playwright/test";
const total = (n: number) => \`Total (\${n}\`;
test.beforeEach(async ({ page }) => {
  await page.goto("/shop");
});
test("one ) line", async () => { expect(1).toBe(1); });
test.describe("checkout", () => {
  // It does not (always) work :)
  test("shows ( the total", async ({ page }) => {
    await expect(page.getByText(/total\\)/)).toHaveText(total(12));

    await page.screenshot();
  });

  test.only(
    "pays",
    async () => {
      expect(")").toBe(")");
    },
  );
});
`;
const at = (line: number, column: number, title: string | null): TestPlace => ({ file: "shop.spec.ts", line, column, title });
const PLACES = [at(6, 1, "one ) line"), at(7, 6, null), at(9, 3, "checkout › shows ( the total"), at(15, 8, "checkout › pays")];

describe("the test a line is in", () => {
  it.each([
    [6, 6],
    [9, 9],
    [10, 9],
    [12, 9],
    [13, 9],
    [15, 15],
    [18, 15],
    [20, 15],
  ])("line %i is of the test on line %i", (line, start) => {
    expect(lineOfTest(PLACES, SOURCE, line)).toBe(start);
  });

  it("the first line of a group stays: Playwright runs the group", () => {
    expect(lineOfTest(PLACES, SOURCE, 7)).toBe(7);
  });

  it.each([1, 4, 8, 14, 21, 99])("line %i is of none", (line) => {
    expect(lineOfTest(PLACES, SOURCE, line)).toBeNull();
  });

  it("without an end that can be found, a test goes on to the next", () => {
    expect(lineOfTest([at(1, 1, "a"), at(5, 1, "b")], "test('a', `${`\n(\n\n\ntest('b'", 3)).toBe(1);
  });

  it("finds the end of a call past brackets in text, comments and patterns", () => {
    expect(lastLineOfCall(SOURCE, 9, 3)).toBe(13);
    expect(lastLineOfCall(SOURCE, 15, 8)).toBe(20);
    expect(lastLineOfCall("no call here", 1, 1)).toBeNull();
    expect(lastLineOfCall(SOURCE, 400, 1)).toBeNull();
  });

  it("a line in no test is answered with the line and the tests nearby", () => {
    const places = [...PLACES, at(40, 1, "far away"), at(40, 1, "far away")];
    const said = noTestAt("tests/shop.spec.ts", 14, places);
    expect(said).toBe(
      'No test is on line 14 of tests/shop.spec.ts. The tests nearby are on line 6 ("one ) line"), line 9 ("checkout › shows ( the total") and line 15 ("checkout › pays"). ' +
        "Give a line of one of them, or the file without a line.",
    );
    expect(noTestAt("a.spec.ts", 3, [at(9, 1, "x".repeat(300))]).length).toBeLessThan(250);
  });
});

describe("the tests Playwright lists", () => {
  let file: string;
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "test-lines-")), "listed.jsonl");
    vi.stubEnv(PROGRESS_FILE_VARIABLE, file);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  const place = (line: number, column = 1) => ({ file: "/p/shop.spec.ts", line, column });
  const root = { type: "file", location: undefined, parent: undefined };
  const group = { type: "describe", location: place(7, 6), parent: root };
  const tests = [
    { titlePath: () => ["", "chromium", "shop.spec.ts", "one"], location: place(6), parent: root },
    { titlePath: () => ["", "chromium", "shop.spec.ts", "checkout", "pays"], location: place(15, 8), parent: group },
  ];
  const list = (): void => new ProgressReporter().onBegin({ projects: [{ name: "chromium" }] }, { allTests: () => tests });

  it("come with their places, and with those of their groups, when they are asked for", () => {
    vi.stubEnv(PLACES_VARIABLE, "1");
    list();
    expect(readListed(file)).toEqual({
      projects: [{ name: "chromium", browser: "chromium" }],
      places: [
        { ...place(6), title: "one" },
        { ...place(7, 6), title: null },
        { ...place(15, 8), title: "checkout › pays" },
      ],
    });
  });

  it("are left out of the progress of a run", () => {
    list();
    expect(fs.readFileSync(file, "utf8")).not.toContain("pays");
    expect(readListed(file)).toMatchObject({ places: [] });
  });
});
