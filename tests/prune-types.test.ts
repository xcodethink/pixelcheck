/**
 * scripts/prune-types.mjs: the package ships only the type declarations its
 * public entry leads to, and a build whose entry leads nowhere stops.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve("scripts/prune-types.mjs");
let dir: string;

const write = (file: string, text: string): void => {
  const full = path.join(dir, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
};
const left = (): string[] =>
  (fs.readdirSync(path.join(dir, "dist"), { recursive: true }) as string[])
    .filter((f) => /\.(d\.ts|js)$/.test(f))
    .map((f) => f.split(path.sep).join("/"))
    .sort();
const prune = (): { status: number | null; output: string } => {
  const r = spawnSync(process.execPath, [SCRIPT, dir], { encoding: "utf8" });
  return { status: r.status, output: r.stdout + r.stderr };
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "prune-types-"));
  write("package.json", JSON.stringify({ types: "dist/index.d.ts" }));
});
afterEach(() => {
  for (const f of (fs.readdirSync(dir, { recursive: true }) as string[]).sort().reverse()) {
    const full = path.join(dir, f);
    if (fs.statSync(full).isDirectory()) fs.rmdirSync(full);
    else fs.unlinkSync(full);
  }
  fs.rmdirSync(dir);
});

describe("prune-types", () => {
  it("keeps what the entry leads to by any kind of import, and no other declaration", () => {
    write("dist/index.d.ts", 'export { a } from "./a.js";\nexport * from "./sub/b.js";\nexport declare const z: import("./z.js").Z;\nimport "zod";\n');
    write("dist/a.d.ts", 'import type { C } from "./c.js";\nexport declare const a: C;\n');
    write("dist/c.d.ts", 'import "./side.js";\nexport interface C {}\n');
    write("dist/side.d.ts", "export {};\n");
    write("dist/sub/b.d.ts", 'export type { C } from "../c.js";\n');
    write("dist/z.d.ts", "export interface Z {}\n");
    write("dist/cli.d.ts", 'import { a } from "./a.js";\n');
    write("dist/sub/inside.d.ts", "export {};\n");
    write("dist/cli.js", "");
    write("dist/sub/inside.js", "");
    expect(prune()).toMatchObject({ status: 0 });
    expect(left()).toEqual(["a.d.ts", "c.d.ts", "cli.js", "index.d.ts", "side.d.ts", "sub/b.d.ts", "sub/inside.js", "z.d.ts"]);
  });

  it("stops, and deletes nothing, when an import leads nowhere", () => {
    write("dist/index.d.ts", 'export { gone } from "./gone.js";\n');
    write("dist/cli.d.ts", "export {};\n");
    const { status, output } = prune();
    expect(status).not.toBe(0);
    expect(output).toContain('imports "./gone.js", which has no declaration file.');
    expect(left()).toEqual(["cli.d.ts", "index.d.ts"]);
  });
});
