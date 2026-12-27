/**
 * The package has no source maps, and its files do not point to any.
 *
 * `package.json` keeps `.map` files out of the package. The compiled files
 * still ended with a comment that named one, so a debugger or an error tracker
 * in a user's project looked for 298 files that were never published.
 */
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";

const REPO = path.resolve(__dirname, "..");

/** The files under `dir` that the package has code in. */
function scripts(dir: string): string[] {
  return fs
    .readdirSync(path.join(REPO, dir), { recursive: true, encoding: "utf8" })
    .filter((name) => /\.(js|mjs|d\.ts)$/.test(name))
    .map((name) => path.join(dir, name));
}

describe("source maps", () => {
  it("are not in the package", () => {
    const { files } = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")) as { files: string[] };
    expect(files).toContain("!dist/**/*.map");
  });

  it("are not named by any file of the package (after `npm run build`)", () => {
    const code = [...scripts("dist"), "scripts/postinstall.mjs", "scripts/chmod-bins.mjs"];
    expect(code.length).toBeGreaterThan(200);
    // Only at the start of a line: a string that holds the words is no pointer.
    const pointing = code.filter((file) => /^\/\/# sourceMappingURL=/m.test(fs.readFileSync(path.join(REPO, file), "utf8")));
    expect(pointing).toEqual([]);
  });
});
