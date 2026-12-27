/**
 * The README's persona and country counts must match the bundled personas/.
 *
 * The counts are written out by hand in several places (tagline, comparison
 * tables, directory tree) and drifted twice: a persona was added without the
 * numbers or the persona table following. This reads the real directory and
 * checks every count the README states, in digits or in words.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";

const root = path.resolve(__dirname, "..");
const readme = fs.readFileSync(path.join(root, "README.md"), "utf-8");
const personaFiles = fs
  .readdirSync(path.join(root, "personas"))
  .filter((f) => f.endsWith(".yaml"));

const countries = new Set(
  personaFiles.map((f) => {
    const text = fs.readFileSync(path.join(root, "personas", f), "utf-8");
    const m = /^country:\s*(\S+)/m.exec(text);
    if (!m) throw new Error(`${f} has no country field`);
    return m[1]!;
  }),
);

const WORDS: Record<string, number> = {
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  "twenty-one": 21, "twenty-two": 22, "twenty-three": 23, "twenty-four": 24,
};

/** Every number the README puts directly before `noun` (digits or words). */
function statedCounts(pattern: RegExp): Array<{ text: string; value: number }> {
  const out: Array<{ text: string; value: number }> = [];
  for (const m of readme.matchAll(pattern)) {
    // "1 scenario × 5 personas" is a worked example about a subset.
    if (/×\s*$/.test(readme.slice(Math.max(0, m.index! - 3), m.index))) continue;
    const raw = m[1]!.toLowerCase();
    const value = /^\d+$/.test(raw) ? Number(raw) : WORDS[raw];
    if (value === undefined) throw new Error(`unrecognised count "${m[0]}"`);
    out.push({ text: m[0], value });
  }
  return out;
}

const NUMBER = `(\\d+|${Object.keys(WORDS)
  .sort((x, y) => y.length - x.length)
  .join("|")})`;

describe("README persona counts", () => {
  it("states the number of bundled personas everywhere it gives one", () => {
    const stated = statedCounts(
      new RegExp(`\\b${NUMBER}(?:[ -](?:built-in|shared|different|real))?[ -](?:personas?|users)\\b`, "gi"),
    );
    // The tagline, the preset intro, the comparison tables, the persona
    // section and the directory tree all state it.
    expect(stated.length).toBeGreaterThanOrEqual(6);
    for (const s of stated) {
      expect(s.value, `README says "${s.text}"`).toBe(personaFiles.length);
    }
  });

  it("states the number of countries and regions everywhere it gives one", () => {
    const stated = statedCounts(new RegExp(`\\b${NUMBER}[ -]countr(?:y|ies)\\b`, "gi"));
    expect(stated.length).toBeGreaterThanOrEqual(4);
    for (const s of stated) {
      expect(s.value, `README says "${s.text}"`).toBe(countries.size);
    }
  });

  it("describes every bundled persona in the persona table as its file does", () => {
    const lines = readme.split("\n");
    const header = lines.findIndex((l) => l.startsWith("| Persona | Who |"));
    expect(header, "persona table header not found").toBeGreaterThan(-1);
    const rows: string[][] = [];
    for (let i = header + 2; i < lines.length && lines[i]!.startsWith("|"); i++) {
      rows.push(lines[i]!.split("|").slice(1, -1).map((cell) => cell.trim()));
    }
    const stated = rows.map(([id, who, , device, connection, tier]) => ({
      id: id!.replace(/`/g, ""),
      age: /, (\d+)$/.exec(who!)?.[1],
      screen: /(\d+ \u00d7 \d+)$/.exec(device!)?.[1],
      connection,
      tier: tier!.toLowerCase(),
    }));
    const real = personaFiles.map((f) => {
      const p = parse(fs.readFileSync(path.join(root, "personas", f), "utf-8"));
      return {
        id: p.id,
        age: /\((\d+)/.exec(p.display_name)?.[1],
        screen: `${p.viewport.width} \u00d7 ${p.viewport.height}`,
        connection: p.network_profile,
        tier: p.payment_tier,
      };
    });
    expect(stated).toEqual(real);
  });
});
