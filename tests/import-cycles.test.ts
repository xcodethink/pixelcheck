/**
 * Source files that import each other in a circle work or fail depending on
 * which of them a command, a script or a test loads first: a constant of one
 * is not there yet when another needs it at once. Vitest does not show that,
 * Node does, so the imports themselves are checked.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

/** The files of ours that `file` loads: not those it only takes types from, nor what it loads later with `import()`. */
function loadedBy(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf-8"), ts.ScriptTarget.Latest);
  return source.statements.flatMap((s) => {
    if (!(ts.isImportDeclaration(s) || ts.isExportDeclaration(s)) || !s.moduleSpecifier) return [];
    const from = (s.moduleSpecifier as ts.StringLiteral).text;
    if (!from.startsWith(".")) return [];
    if (ts.isExportDeclaration(s) ? s.isTypeOnly : s.importClause?.isTypeOnly) return [];
    const named = ts.isExportDeclaration(s) ? s.exportClause : s.importClause?.name ? undefined : s.importClause?.namedBindings;
    if (named && (ts.isNamedImports(named) || ts.isNamedExports(named)) && named.elements.every((e) => e.isTypeOnly)) return [];
    const target = path.resolve(path.dirname(file), from.replace(/\.js$/, ".ts"));
    return [existsSync(target) ? target : `${target}x`].filter((t) => existsSync(t));
  });
}

/** The groups of files that all lead to each other, by name. */
function circles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const reach = new Map(
    [...graph.keys()].map((from) => {
      const seen = new Set<string>();
      const next = [...graph.get(from)!];
      for (let f = next.pop(); f !== undefined; f = next.pop()) {
        if (seen.has(f)) continue;
        seen.add(f);
        next.push(...(graph.get(f) ?? []));
      }
      return [from, seen] as const;
    }),
  );
  const groups = [...reach].filter(([f, to]) => to.has(f)).map(([f, to]) => [...to].filter((t) => reach.get(t)?.has(f)).sort().join("\n"));
  return [...new Set(groups)].map((g) => g.split("\n")).sort();
}

describe("the source files", () => {
  // Reads and parses every source file: under a second here, over five on a slow CI machine.
  it("do not import each other in a circle, but for two that need nothing of each other while they load", { timeout: 60_000 }, () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf-8" })
      .filter((f) => /(?<!\.d)\.tsx?$/.test(f))
      .map((f) => path.join(SRC, f));
    expect(files.length).toBeGreaterThan(200);
    const found = circles(new Map(files.map((f) => [f, loadedBy(f)])));
    expect(found.map((g) => g.map((f) => path.relative(SRC, f).replaceAll("\\", "/")))).toEqual([
      ["core/charged-call.ts", "core/cost-guard.ts", "core/llm.ts"],
      ["core/primitives/judge.ts", "core/primitives/see.ts", "core/visual-collector.ts"],
    ]);
  });
});
