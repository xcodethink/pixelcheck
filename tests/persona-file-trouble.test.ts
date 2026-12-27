/** What the loader says about a persona file it cannot use: which file and which field, never the file's text. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadPersonaFile, loadPersonas, loadProjectPersonas, resolveBundledPersonasDir } from "../src/core/persona.js";

let dir: string;
const PERSONA = "display_name: A\ncountry: US\nlanguage: en\nlocale: en-US\ntimezone: UTC\ndevice_class: desktop\npayment_tier: free\nmental_model: none\n";
const write = (file: string, text: string): string => {
  fs.writeFileSync(path.join(dir, file), text);
  return path.join(dir, file);
};
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "persona-trouble-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a persona file that cannot be used", () => {
  it("with an id that is taken is named together with the file that has it", () => {
    write("buyer.yaml", `id: us\n${PERSONA}`);
    write("visitor.yml", `id: us\n${PERSONA}`);
    expect(() => loadPersonas(dir)).toThrow('Duplicate persona id "us" in visitor.yml and buyer.yaml');
  });

  it("with a wrong entry in a list is named with the place in the list", () => {
    const file = write("a.yaml", `id: us\n${PERSONA}critical_concerns: [price, 7]\n`);
    expect(() => loadPersonaFile(file)).toThrow(/^Invalid persona a\.yaml:\n {2}- critical_concerns\.1: /);
  });

  it("with a wrong login is named without the login's own words", () => {
    const file = write("a.yaml", `id: us\n${PERSONA}test_credentials: { blue-horse: 7 }\n`);
    expect(() => loadPersonaFile(file)).toThrow(/- test_credentials: /);
    expect(() => loadPersonaFile(file)).not.toThrow(/blue-horse/);
  });

  it("that is not there or not YAML says so, with the place of the mistake", () => {
    expect(() => loadPersonaFile(path.join(dir, "gone.yaml"))).toThrow("Could not read persona gone.yaml (ENOENT).");
    expect(() => loadPersonaFile(write("b.yaml", "id: us\n  name: blue horse\n"))).toThrow(/^Invalid persona b\.yaml: not valid YAML at line \d+, column \d+ \(\w+\)\.$/);
  });
});

it("a personas folder that is empty or not there leaves the ones PixelCheck brings", () => {
  const bundled = loadPersonas(resolveBundledPersonasDir()!);
  expect(bundled.size).toBeGreaterThan(5);
  expect(loadProjectPersonas(dir)).toEqual(bundled);
  expect(loadProjectPersonas(path.join(dir, "nope"))).toEqual(bundled);
});
