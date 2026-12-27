/**
 * A failing test turns green when its assertion is deleted or it is skipped.
 * The counts are of the code as written, so a run that stops early does not
 * change them.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { compareTestCode, countTestCode } from "../../src/core/test-runner/test-code-counts.js";

describe("countTestCode", () => {
  it("counts expect, expect.soft and expect.poll", () => {
    const source = `
      expect(a).toBe(1);
      await expect(page.locator("#x")).toBeVisible();
      expect.soft(a).toBe(2);
      await expect.poll(() => n).toBe(3);
      expect(o).toEqual(expect.objectContaining({ b: expect.any(Number) }));
      const softly = expect.configure({ soft: true });
      expect.extend({});
      unexpected(1);
    `;
    expect(countTestCode(source)).toEqual({ assertions: 5, skips: 0 });
  });

  it("does not count what is commented out or quoted", () => {
    const source = [
      "// expect(a).toBe(1);",
      "/* expect(b).toBe(1);",
      "   expect(c).toBe(1); */",
      'const s = "expect(d)", t = \'expect(e)\', u = `expect(f)`;',
      'const quote = "a \\" b // c"; expect(g).toBe(1);',
      "open(); // don't expect(h)",
      "await page.waitForURL(/https?:\\/\\//); expect(i).toBe(1);",
      "expect(x / 2).toBe(1); // expect(j)",
    ].join("\n");
    expect(countTestCode(source).assertions).toBe(3);
  });

  it("counts skips and fixmes on tests and groups", () => {
    expect(countTestCode('test.skip("a", f); test.describe.skip("b", f); test.fixme("c", f); test.skip(); // test.skip("d")').skips).toBe(4);
  });
});

describe("compareTestCode", () => {
  let dir: string;
  let record: string;
  const write = (file: string, text: string) => fs.writeFileSync(path.join(dir, file), text);
  const compare = (...files: string[]) => compareTestCode(dir, files, record);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-code-counts-"));
    record = path.join(dir, "record.json");
    write("a.spec.ts", "expect(1); expect(2); expect(3);");
    write("b.spec.ts", "expect(1); expect(2);");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("says nothing at the first run, and nothing when nothing is less", () => {
    expect(compare("a.spec.ts", "b.spec.ts")).toEqual({ assertions: 5, notes: [] });
    write("a.spec.ts", "expect(1); expect(2); expect(3); expect(4);");
    expect(compare("a.spec.ts", "b.spec.ts")).toEqual({ assertions: 6, notes: [] });
  });

  it("says once when an assertion is gone", () => {
    compare("a.spec.ts", "b.spec.ts");
    write("a.spec.ts", "// expect(1);\nexpect(2);");
    expect(compare("a.spec.ts", "b.spec.ts")).toEqual({
      assertions: 3,
      notes: ["2 assertions fewer than at the last run (a.spec.ts: 3 to 1). A test must not pass because it checks less."],
    });
    expect(compare("a.spec.ts", "b.spec.ts").notes).toEqual([]);
  });

  it("says when a test was skipped since", () => {
    compare("a.spec.ts");
    write("a.spec.ts", 'test.skip("x", () => { expect(1); expect(2); expect(3); });');
    expect(compare("a.spec.ts").notes).toEqual(["1 skip more than at the last run (a.spec.ts). A skipped test checks nothing."]);
  });

  it("does not take a run of one file for the loss of the others, but notices a deleted file", () => {
    compare("a.spec.ts", "b.spec.ts");
    expect(compare("a.spec.ts").notes).toEqual([]);
    fs.rmSync(path.join(dir, "b.spec.ts"));
    expect(compare("a.spec.ts").notes).toEqual(["Gone since the last run: b.spec.ts, with 2 assertions."]);
    expect(compare("a.spec.ts").notes).toEqual([]);
  });

  it("starts again when the record cannot be read", () => {
    fs.writeFileSync(record, "{");
    expect(compare("a.spec.ts")).toEqual({ assertions: 3, notes: [] });
    write("a.spec.ts", "expect(1);");
    expect(compare("a.spec.ts").notes).toHaveLength(1);
  });
});
