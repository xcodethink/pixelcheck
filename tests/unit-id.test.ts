/**
 * A persona's id and a scenario's id name the folder a unit's files go to
 * (`<run>/<persona>__<scenario>/`) and its baseline pictures, so an id must
 * not be able to name a place outside them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadPersonaFile, loadPersonas, resolveBundledPersonasDir } from "../src/core/persona.js";
import { loadScenarioFile } from "../src/core/scenario.js";
import type { Recorder } from "../src/core/recorder.js";
import { executeStep, type StepContext } from "../src/handlers/index.js";

const diffed = vi.hoisted(() => [] as string[]);
vi.mock("../src/core/visual-diff.js", () => ({
  diffAgainstBaseline: async (opts: { baseline: string }) => {
    diffed.push(opts.baseline);
    return { computed: false, regression: false };
  },
}));

const ROOT = path.resolve(import.meta.dirname, "..");

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "unit-id-"));
  diffed.length = 0;
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function personaFile(id: string): string {
  const file = path.join(dir, "someone.yaml");
  fs.writeFileSync(
    file,
    `id: ${JSON.stringify(id)}
display_name: Tester
country: JP
language: ja
locale: ja-JP
timezone: Asia/Tokyo
device_class: desktop
payment_tier: free
mental_model: tester
`,
  );
  return file;
}

function scenarioFile(id: string): string {
  const file = path.join(dir, "flow.yaml");
  fs.writeFileSync(
    file,
    `id: ${JSON.stringify(id)}
name: Flow
priority: P0
goal: g
applies_to: { personas: [u1] }
steps:
  - { id: s1, type: visit, url: "https://example.com" }
`,
  );
  return file;
}

const REFUSED: Array<[string, string]> = [
  ["a path out of the folder", "../../x"],
  ["a path into a subfolder", "a/b"],
  ["a Windows path", "..\\x"],
  ["a leading dot", ".hidden"],
  ["only dots", ".."],
  ["a space", "my flow"],
  ["a letter outside ASCII", "überweisung"],
  ["a NUL", "a\u0000b"],
  ["a line break at the end", "flow\n"],
  ["81 characters", "a".repeat(81)],
  ["nothing", ""],
];

describe("persona and scenario ids", () => {
  it.each(REFUSED)("an id with %s is refused when the file is loaded, naming the file", (_what, id) => {
    expect(() => loadPersonaFile(personaFile(id))).toThrow(/^Invalid persona someone\.yaml:\n {2}- id: .*letters, digits/);
    expect(() => loadScenarioFile(scenarioFile(id))).toThrow(/^Invalid scenario flow\.yaml:\n {2}- id: .*letters, digits/);
  });

  it.each(["jp-japanese-pro-desktop", "01_smoke.v2", "A", "-x", "_x", "a..b", "a".repeat(80)])(
    "%s is a valid id",
    (id) => {
      expect(loadPersonaFile(personaFile(id)).id).toBe(id);
      expect(loadScenarioFile(scenarioFile(id)).id).toBe(id);
    },
  );

  it("every bundled persona and scenario keeps loading", () => {
    expect(loadPersonas(resolveBundledPersonasDir()!).size).toBe(19);
    const files = fs.readdirSync(path.join(ROOT, "scenarios")).filter((f) => /\.ya?ml$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(() => loadScenarioFile(path.join(ROOT, "scenarios", file))).not.toThrow();
  });
});

describe("a step's id in a baseline picture's name", () => {
  it("cannot lead out of the baseline folder", async () => {
    const shot = path.join(dir, "01-shot.png");
    const ctx = {
      persona: { id: "p" },
      scenario: { id: "s" },
      baselineDir: path.join(dir, "baselines"),
      diffResults: [],
      recorder: {
        screenshot: async () => ({ filepath: shot, sha256: "0" }),
        drainConsoleErrors: () => [],
      } as unknown as Recorder,
    } as unknown as StepContext;
    for (const id of ["../../../../escaped", "..\\..\\escaped", "plain id"]) {
      await executeStep(
        { id, type: "screenshot", full_page: true, critical: false, critical_review: false, retry: 0 } as never,
        ctx,
      );
    }
    expect(diffed.map((f) => path.dirname(f))).toEqual(Array(3).fill(path.join(dir, "baselines")));
    // A name that was already safe is unchanged, so its baseline is still found.
    expect(path.basename(diffed[2]!)).toBe("p__s__plain id.png");
  });
});
