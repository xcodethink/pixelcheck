import { describe, it, expect } from "vitest";
import * as path from "node:path";

import { parseTscOutput, compareToBaseline, lowerBaseline } from "../scripts/check-test-types.js";

const ROOT = path.resolve("/repo");

describe("check-test-types — parsing tsc output", () => {
  it("counts errors per file, with repository-relative forward-slash paths", () => {
    const out = [
      "tests/a.test.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "tests/a.test.ts(9,1): error TS2554: Expected 1 arguments, but got 0.",
      "tests/sub/b.test.ts(1,10): error TS2353: Object literal may only specify known properties.",
      "  Continuation line of a long message, without a location.",
      "",
    ].join("\n");
    expect(parseTscOutput(out, ROOT)).toEqual({
      counts: { "tests/a.test.ts": 2, "tests/sub/b.test.ts": 1 },
      unattributed: [],
    });
  });

  it("reads Windows line endings", () => {
    const out = "tests/a.test.ts(1,1): error TS1005: ';' expected.\r\ntests/a.test.ts(2,1): error TS1005: ';' expected.\r\n";
    expect(parseTscOutput(out, ROOT).counts).toEqual({ "tests/a.test.ts": 2 });
  });

  it("reports an error that names no file instead of ignoring it", () => {
    const out = "error TS5058: The specified path does not exist: 'tsconfig.tests.json'.\n";
    expect(parseTscOutput(out, ROOT)).toEqual({
      counts: {},
      unattributed: ["error TS5058: The specified path does not exist: 'tsconfig.tests.json'."],
    });
  });
});

describe("check-test-types — the ratchet", () => {
  it("passes when every file matches its baseline", () => {
    expect(compareToBaseline({ "tests/a.ts": 2 }, { "tests/a.ts": 2 })).toEqual({ over: [], under: [] });
  });

  it("fails a file with more errors than its baseline, including a new file", () => {
    expect(compareToBaseline({ "tests/a.ts": 3, "tests/new.ts": 1 }, { "tests/a.ts": 2 })).toEqual({
      over: [
        { file: "tests/a.ts", baseline: 2, actual: 3 },
        { file: "tests/new.ts", baseline: 0, actual: 1 },
      ],
      under: [],
    });
  });

  it("flags a file with fewer errors, and a baselined file that is now clean or gone", () => {
    expect(compareToBaseline({ "tests/a.ts": 1 }, { "tests/a.ts": 2, "tests/gone.ts": 4 })).toEqual({
      over: [],
      under: [
        { file: "tests/a.ts", baseline: 2, actual: 1 },
        { file: "tests/gone.ts", baseline: 4, actual: 0 },
      ],
    });
  });

  it("lowering never raises a count or adds a file, and drops clean files", () => {
    const baseline = { "tests/a.ts": 2, "tests/b.ts": 3, "tests/c.ts": 1 };
    const actual = { "tests/a.ts": 1, "tests/b.ts": 5, "tests/new.ts": 2 };
    expect(lowerBaseline(actual, baseline)).toEqual({ "tests/a.ts": 1, "tests/b.ts": 3 });
  });
});
