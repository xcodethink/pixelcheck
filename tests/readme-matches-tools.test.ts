/**
 * The README must describe the tools and settings the code actually has.
 *
 * Several README statements drifted from the code: the tools table missed
 * two tools, the cache arguments were documented on tools that do not take
 * them and in a spelling the tools ignore, and settings the code reads were
 * missing from the docs. This checks the parts that can be checked
 * mechanically:
 *
 * - the tools table lists every registered tool, with its kind;
 * - the primitives block and the "N browser primitives" count match the
 *   tools whose kind is `primitive`;
 * - every argument in a `tools/call` example exists in that tool's
 *   input schema;
 * - every `mcp__pixelcheck__<tool>` permission rule names a real tool;
 * - every persona id in an example is a bundled persona;
 * - every `PIXELCHECK_*` variable the code reads is in the README's
 *   environment-variable table, or in NOT_IN_README below with the reason,
 *   and the table lists nothing the code does not read;
 * - the number of scoring dimensions, and the coverage floor CONTRIBUTING.md
 *   quotes, match the code.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { ALL_TOOLS } from "../src/mcp/server.js";
import { ScoringDimensionEnum } from "../src/core/types.js";
import vitestConfig from "../vitest.config.js";

const root = path.resolve(__dirname, "..");
const readme = fs.readFileSync(path.join(root, "README.md"), "utf-8");

/** `PIXELCHECK_*` variables the code reads that the README deliberately leaves out. */
const NOT_IN_README: Record<string, string> = {
  PIXELCHECK_LLM_PROVIDER:
    "read only by createProvider(), a library export; the CLI and the MCP tools do not use it",
  PIXELCHECK_LLM_FALLBACK:
    "read only by createProvider(), a library export; the CLI and the MCP tools do not use it",
};

/**
 * The README text from `heading` up to the next heading of the same or a
 * higher level. Lines inside code fences are not headings: a `# comment`
 * in a shell block must not end the section.
 */
function section(heading: string): string {
  const lines = readme.split("\n");
  const start = lines.indexOf(heading);
  if (start < 0) throw new Error(`README has no "${heading}" heading`);
  const level = /^#+/.exec(heading)![0].length;
  let inFence = false;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i]!.startsWith("```")) inFence = !inFence;
    const m = inFence ? null : /^(#+) /.exec(lines[i]!);
    if (m && m[1]!.length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Every `PIXELCHECK_*` name read through `process.env` in src/ and scripts/. */
function pixelcheckVarsReadByCode(): Set<string> {
  const names = new Set<string>();
  const files = [...walk(path.join(root, "src")), ...walk(path.join(root, "scripts"))];
  for (const file of files) {
    const text = fs.readFileSync(file, "utf-8");
    for (const m of text.matchAll(/process\.env(?:\.|\[["'])(PIXELCHECK_[A-Z0-9_]+)/g)) {
      names.add(m[1]!);
    }
  }
  return names;
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

const primitives = ALL_TOOLS.filter((t) => t.kind === "primitive").map((t) => t.name).sort();

describe("README tools table", () => {
  const rows = () =>
    [...section("### Tools").matchAll(/^\| `([a-z_]+)` \| ([a-z]+) \|/gm)].map((m) => ({
      name: m[1]!,
      kind: m[2]!,
    }));

  it("lists every registered tool once, and nothing else", () => {
    expect(rows().map((r) => r.name).sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
  });

  it("gives each tool the kind it is registered with", () => {
    const kinds = Object.fromEntries(ALL_TOOLS.map((t) => [t.name, t.kind]));
    for (const row of rows()) expect(`${row.name}: ${row.kind}`).toBe(`${row.name}: ${kinds[row.name]}`);
  });
});

describe("README primitives", () => {
  it("the primitives block lists exactly the primitive tools", () => {
    const block = /## PixelCheck is the bridge\.[\s\S]*?```\n([\s\S]*?)```/.exec(readme)?.[1] ?? "";
    const listed = [...block.matchAll(/^([a-z_]+)\(/gm)].map((m) => m[1]!).sort();
    expect(listed).toEqual(primitives);
  });

  it('every "N browser primitives" / "N primitives" count matches', () => {
    const counts = [...readme.matchAll(/\b([A-Za-z]+) (?:browser )?primitives\b/g)]
      .map((m) => m[1]!.toLowerCase())
      .filter((w) => w in WORD_NUMBERS);
    expect(counts.length).toBeGreaterThan(0);
    expect(readme).toMatch(/\b[A-Z][a-z]+ browser primitives\b/);
    for (const word of counts) expect(`${word}: ${WORD_NUMBERS[word]}`).toBe(`${word}: ${primitives.length}`);
  });
});

describe("README tools/call examples", () => {
  const mcp = section("## MCP Server");
  const examples = [...mcp.matchAll(/#### `([a-z_]+)`[^\n]*\n[\s\S]*?```jsonc\n\/\/ MCP tools\/call arguments[^\n]*\n([\s\S]*?)```/g)];

  it("finds an example for each primitive", () => {
    expect(examples.map((m) => m[1]).filter((n) => primitives.includes(n!)).sort()).toEqual(primitives);
  });

  it.each(examples.map((m) => [m[1]!, m[2]!] as const))(
    "every top-level argument in the %s example is in its input schema",
    (name, body) => {
      const tool = ALL_TOOLS.find((t) => t.name === name);
      expect(tool, `no tool named ${name}`).toBeDefined();
      const props = Object.keys(
        (tool!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {},
      );
      const keys = [...body.matchAll(/^ {2}"([A-Za-z_]+)":/gm)].map((m) => m[1]!);
      for (const key of keys) expect(props, `${name}.${key}`).toContain(key);
    },
  );
});

describe("README persona ids", () => {
  it("every persona id in an example is a bundled persona", () => {
    const bundled = new Set(
      fs.readdirSync(path.join(root, "personas")).filter((f) => f.endsWith(".yaml")).map((f) => f.slice(0, -5)),
    );
    const ids = [...readme.matchAll(/"persona": "([a-z0-9-]+)"|--personas? ([a-z0-9-]+)/g)].map((m) => m[1] ?? m[2]!);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => !bundled.has(id))).toEqual([]);
  });
});

describe("README permission rules", () => {
  it("every mcp__pixelcheck__<tool> rule names a registered tool", () => {
    const names = new Set(ALL_TOOLS.map((t) => t.name));
    const rules = [...readme.matchAll(/mcp__pixelcheck__([a-z_*]+)/g)].map((m) => m[1]!);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule === "*" || names.has(rule), rule).toBe(true);
  });
});

describe("README environment variables", () => {
  const read = pixelcheckVarsReadByCode();
  /** Read inside each test, so a missing table fails these tests rather than the whole file. */
  const documented = (): Set<string> =>
    new Set(
      [...section("## Environment variables").matchAll(/^\| `(PIXELCHECK_[A-Z0-9_]+)` \|/gm)].map(
        (m) => m[1]!,
      ),
    );

  it("documents every PIXELCHECK_* variable the code reads, or says why not", () => {
    const table = documented();
    const missing = [...read].filter((v) => !table.has(v) && !(v in NOT_IN_README));
    expect(missing).toEqual([]);
  });

  it("documents no PIXELCHECK_* variable the code does not read", () => {
    expect([...documented()].filter((v) => !read.has(v))).toEqual([]);
  });

  it("keeps the exemption list current", () => {
    const table = documented();
    for (const name of Object.keys(NOT_IN_README)) {
      expect(read.has(name), `${name} is no longer read`).toBe(true);
      expect(table.has(name), `${name} is now documented`).toBe(false);
    }
  });
});

describe("numbers in the documents", () => {
  const contributing = fs.readFileSync(path.join(root, "CONTRIBUTING.md"), "utf-8");

  it("every count of scoring dimensions is the number there are", () => {
    const counts = [...readme.matchAll(/(\d+)[ -]dimensions?\b/g)].map((m) => Number(m[1]));
    expect(counts.length).toBeGreaterThan(1);
    expect(new Set(counts)).toEqual(new Set([ScoringDimensionEnum.options.length]));
  });

  it("CONTRIBUTING.md quotes the coverage floor in vitest.config.ts", () => {
    const floor = (vitestConfig as { test: { coverage: { thresholds: Record<string, number> } } }).test.coverage.thresholds;
    expect(contributing).toContain(`(${floor.statements}/${floor.branches}/${floor.functions}/${floor.lines})`);
  });

  it("tells CI users not to gate on the number of issues", () => {
    expect(readme).toMatch(/Gate on the exit code and `--min-score`, not on the number of issues\./);
  });
});
