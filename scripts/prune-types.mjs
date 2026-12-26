#!/usr/bin/env node
/**
 * Delete the type declarations in dist that the package's own types never
 * lead to.
 *
 * `tsc` writes a `.d.ts` for every source file. The package has one public
 * entry, `dist/index.d.ts` (`types` in package.json), and most files are not
 * reachable from it: commands, MCP tools, the network guard's inside. Nobody
 * can use those declarations, and they made up a sixth of the download.
 *
 * What an entry leads to is followed through every relative import. An
 * import that leads nowhere stops the build: it would reach a user as a type
 * that silently became `any`.
 *
 * Usage: node scripts/prune-types.mjs [package folder]
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const dist = path.join(root, "dist");

/** `from "./x.js"`, `import "./x.js"` and `import("./x.js")`: every way a declaration names another file. */
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** The declaration file an import in `file` means. */
function declarationOf(file, specifier) {
  const target = path.resolve(path.dirname(file), specifier);
  for (const candidate of [target.replace(/\.js$/, ".d.ts"), `${target}.d.ts`, path.join(target, "index.d.ts")]) {
    if (candidate.endsWith(".d.ts") && fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`${path.relative(root, file)} imports "${specifier}", which has no declaration file.`);
}

const needed = new Set();
const queue = [path.resolve(root, pkg.types)];
while (queue.length > 0) {
  const file = queue.pop();
  if (needed.has(file)) continue;
  needed.add(file);
  for (const [, specifier] of fs.readFileSync(file, "utf8").matchAll(RELATIVE_IMPORT)) queue.push(declarationOf(file, specifier));
}

let removed = 0;
for (const entry of fs.readdirSync(dist, { recursive: true })) {
  const file = path.join(dist, entry);
  if (!file.endsWith(".d.ts") || needed.has(file)) continue;
  fs.unlinkSync(file);
  removed++;
}
console.log(`types: kept ${needed.size} declaration files, removed ${removed} nothing public leads to`);
