/**
 * The Node floor is the one the browser-automation engine supports.
 *
 * `engines.node` said `>=22.0.0` and doctor accepted any 22.x, but Stagehand
 * declares `^20.19.0 || >=22.12.0`. On 22.0 to 22.11 doctor said the
 * environment was fine and the engine then ran on a Node it does not
 * support. The floor is now 22.12, in package.json, the lockfile and doctor.
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { _MIN_NODE_FOR_TESTS, meetsNodeFloor } from "../src/commands/doctor.js";

const root = path.resolve(import.meta.dirname, "..");
const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;

function enginesNode(pkg: Record<string, unknown>): string {
  return ((pkg.engines ?? {}) as { node?: string }).node ?? "";
}

/** The `>=X.Y.Z` floor in an engines range, as [major, minor, patch]. */
function lowerBound(range: string): [number, number, number] {
  const m = />=\s*(\d+)\.(\d+)\.(\d+)/.exec(range);
  if (!m) throw new Error(`no >= bound in "${range}"`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

describe("Node floor", () => {
  it("is the same in package.json, the lockfile and doctor", () => {
    const declared = enginesNode(readJson(path.join(root, "package.json")));
    expect(declared).toBe(`>=${_MIN_NODE_FOR_TESTS}.0`);
    const lock = readJson(path.join(root, "package-lock.json")) as { packages: Record<string, Record<string, unknown>> };
    expect(enginesNode(lock.packages[""]!)).toBe(declared);
  });

  it("is not below the floor Stagehand declares for its newest major", () => {
    // From the lockfile, which records what each package declares: the suite
    // also runs with this optional package not installed.
    const lock = readJson(path.join(root, "package-lock.json")) as { packages: Record<string, Record<string, unknown>> };
    const theirs = lowerBound(enginesNode(lock.packages["node_modules/@browserbasehq/stagehand"]!));
    const ours = lowerBound(enginesNode(readJson(path.join(root, "package.json"))));
    const cmp = ours[0] - theirs[0] || ours[1] - theirs[1] || ours[2] - theirs[2];
    expect(cmp, `package.json allows Node ${ours.join(".")}, Stagehand needs ${theirs.join(".")}`).toBeGreaterThanOrEqual(0);
  });

  it("doctor accepts 22.12 and later, and refuses 22.11 and 20", () => {
    for (const v of ["22.12.0", "v22.12.1", "22.20.0", "24.0.0", "26.1.3"]) expect(meetsNodeFloor(v), v).toBe(true);
    for (const v of ["22.11.9", "22.0.0", "20.19.0", "18.20.4", "", "x.y.z"]) expect(meetsNodeFloor(v), v).toBe(false);
  });
});
