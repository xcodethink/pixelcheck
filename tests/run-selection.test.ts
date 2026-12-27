/**
 * Which scenarios run as which personas, and what a run with none of them
 * says: the id that does not exist, or whom the scenarios apply to, and what
 * to write instead.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { defaultPersona, loadPersonas, loadProjectPersonas, resolveBundledPersonasDir } from "../src/core/persona.js";
import { selectUnits } from "../src/core/run-selection.js";
import { PersonaSchema, ScenarioSchema, type Scenario } from "../src/core/types.js";

const persona = (id: string) =>
  PersonaSchema.parse({ id, display_name: id, country: "US", language: "English", locale: "en-US", timezone: "UTC", device_class: "desktop", payment_tier: "free", mental_model: "a visitor" });
const scenario = (id: string, personas: string[], mode: "scripted" | "autonomous" = "scripted"): Scenario =>
  ScenarioSchema.parse({
    id, name: id, priority: "P1", goal: "g", applies_to: { personas }, mode,
    ...(mode === "scripted" ? { steps: [{ id: "open", type: "visit", url: "https://shop.example" }] } : { start_url: "https://shop.example", success_criteria: [{ id: "c", description: "d" }] }),
  });

const PERSONAS = new Map(["us-english-free-mobile", "uk-english-power-desktop", "jp-japanese-pro-desktop"].map((id) => [id, persona(id)]));

function select(scenarios: Scenario[], asked: { scenarioIds?: string[]; personaIds?: string[]; mode?: string } = {}) {
  return selectUnits({
    scenarios: new Map(scenarios.map((s) => [s.id, s])),
    personas: PERSONAS,
    scenarioIds: [], personaIds: [], scenariosDir: "/shop/scenarios",
    commandFor: (id) => `pixelcheck run --persona ${id}`,
    ...asked,
  });
}
const refusal = (...args: Parameters<typeof select>): string => {
  try {
    select(...args);
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error("nothing was refused");
};
const smoke = scenario("smoke", ["uk-english-power-desktop"]);

describe("a run with nothing to run", () => {
  it("names a persona id that does not exist and the one that was meant", () => {
    expect(refusal([smoke], { personaIds: ["uk-english-powr-desktop"] })).toBe(
      'Nothing to run.\nNo persona has the id "uk-english-powr-desktop". Did you mean "uk-english-power-desktop"?',
    );
  });

  it("names a scenario id that does not exist, and the nearest ids when none is close", () => {
    expect(refusal([smoke, scenario("checkout", ["uk-english-power-desktop"])], { scenarioIds: ["smoke-test"] })).toBe(
      'Nothing to run.\nNo scenario has the id "smoke-test". Nearest ids: smoke, checkout.',
    );
  });

  it("says whom the scenarios apply to, the command that works, and the line to add", () => {
    expect(refusal([smoke, scenario("other", ["jp-japanese-pro-desktop"])], { personaIds: ["us-english-free-mobile"] })).toBe(
      [
        "Nothing to run.",
        'No chosen scenario applies to the persona "us-english-free-mobile":',
        '  "smoke" applies to uk-english-power-desktop',
        '  "other" applies to jp-japanese-pro-desktop',
        "Run: pixelcheck run --persona uk-english-power-desktop",
        'Or add "- us-english-free-mobile" to `applies_to.personas` in the file of a scenario.',
      ].join("\n"),
    );
  });

  it("says when the scenarios apply only to personas that do not exist", () => {
    expect(refusal([scenario("smoke", ["uk-english-power-dekstop"])])).toBe(
      'Nothing to run.\nThe scenario "smoke" names a persona that does not exist: "uk-english-power-dekstop". Did you mean "uk-english-power-desktop"?',
    );
  });

  it("says when there is no scenario, or none of the mode", () => {
    expect(refusal([])).toBe("Nothing to run.\nThere is no scenario file (.yaml) in /shop/scenarios.");
    expect(refusal([smoke], { mode: "autonomous" })).toBe("Nothing to run.\nNo chosen scenario has `mode: autonomous`.");
  });
});

describe("a run with something to run", () => {
  it("runs each chosen scenario as the personas it applies to", () => {
    const { matrix, scenarios, warnings } = select([smoke, scenario("other", ["jp-japanese-pro-desktop", "uk-english-power-desktop"])], { personaIds: ["uk-english-power-desktop"] });
    expect(matrix.map((m) => `${m.scenario.id} ${m.personaId}`)).toEqual(["smoke uk-english-power-desktop", "other uk-english-power-desktop"]);
    expect(scenarios.map((s) => s.id)).toEqual(["smoke", "other"]);
    expect(warnings).toEqual([]);
  });

  it("warns about each id that does not exist", () => {
    const { matrix, warnings } = select([scenario("smoke", ["uk-english-power-desktop", "me"])], { scenarioIds: ["smoke", "smokee"], personaIds: ["uk-english-power-desktop", "jp-japanese-pro-desktp"] });
    expect(matrix).toHaveLength(1);
    expect(warnings).toEqual([
      'No scenario has the id "smokee". Did you mean "smoke"?',
      'No persona has the id "jp-japanese-pro-desktp". Did you mean "jp-japanese-pro-desktop"?',
      expect.stringMatching(/^The scenario "smoke" names a persona that does not exist: "me"\. Nearest ids: /),
    ]);
  });
});

describe("a project's personas", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "personas-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const write = (id: string, name = id) => fs.writeFileSync(path.join(dir, `${id}.yaml`), stringify({ ...persona(id), display_name: name }));
  const bundled = loadPersonas(resolveBundledPersonasDir()!);

  it("are added to the bundled ones, and replace the one with the same id", () => {
    write("me");
    write("uk-english-power-desktop", "Our own");
    const all = loadProjectPersonas(dir);
    expect(all.size).toBe(bundled.size + 1);
    expect(all.get("uk-english-power-desktop")!.display_name).toBe("Our own");
    expect(all.has("us-english-free-mobile")).toBe(true);
  });

  it("are the ones a run takes when it names none", () => {
    write("zz");
    expect(defaultPersona(loadProjectPersonas(dir)).id).toBe("zz");
    expect(defaultPersona(bundled).id).toBe("uk-english-power-desktop");
  });

  it("are not needed", () => {
    expect([...loadProjectPersonas(path.join(dir, "nowhere")).keys()]).toEqual([...bundled.keys()]);
  });
});
