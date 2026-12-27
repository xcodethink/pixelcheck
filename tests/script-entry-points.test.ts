/**
 * The repository gates must run, not just exit 0, however they are started.
 *
 * `npm test` runs check-no-console, check-english-only and
 * check-no-internal-refs before vitest, on every CI platform. Their entry
 * check compared `import.meta.url` with `file://${argv[1]}`, which never
 * matches on Windows, for a path with a space, or under a symlink, so there
 * they printed nothing and passed. These tests start each gate as a script
 * and require the line it prints when it actually ran.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isEntryPoint } from "../src/core/entry-point.js";

const REPO = resolve(__dirname, "..");
const POSIX = process.platform !== "win32";

/** Each gate, and text it always prints once main() has run. */
const GATES: ReadonlyArray<[script: string, ran: RegExp]> = [
  ["check-no-console.ts", /no-console/],
  ["check-english-only.ts", /english-only/],
  ["check-no-internal-refs.ts", /no-internal-refs|internal project-tracking identifiers/],
  ["check-vendor-integrity.ts", /vendor-integrity/],
];

function run(script: string): { out: string; detail: string } {
  const tsxCli = createRequire(import.meta.url).resolve("tsx/cli");
  const r = spawnSync(process.execPath, [tsxCli, script], {
    cwd: REPO,
    encoding: "utf8",
    timeout: 45_000,
  });
  const out = `${r.stdout}${r.stderr}`;
  return { out, detail: `script: ${script}\nstatus: ${r.status}\noutput: ${out.slice(0, 2000)}` };
}

describe("isEntryPoint", () => {
  const script = join(REPO, "scripts", "check-no-console.ts");
  const url = pathToFileURL(script).href;

  it("matches the script's own path and nothing else", () => {
    expect(isEntryPoint(url, script)).toBe(true);
    expect(isEntryPoint(url, join(REPO, "scripts", "check-english-only.ts"))).toBe(false);
    expect(isEntryPoint(url, join(REPO, "scripts", "no-such-gate.ts"))).toBe(false);
    expect(isEntryPoint(url, undefined)).toBe(false);
    expect(isEntryPoint(url, "")).toBe(false);
  });

  it.skipIf(!POSIX)("matches through a symlinked directory whose path has a space", () => {
    const dir = mkdtempSync(join(tmpdir(), "gate entry "));
    try {
      symlinkSync(REPO, join(dir, "repo"), "dir");
      expect(isEntryPoint(url, join(dir, "repo", "scripts", "check-no-console.ts"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the check for being the program that runs", () => {
  it("is written once, and everything else calls it", () => {
    const files = ["src", "scripts"].flatMap((dir) =>
      readdirSync(join(REPO, dir), { recursive: true, encoding: "utf8" })
        .filter((name) => /\.(ts|mjs)$/.test(name))
        .map((name) => join(dir, name).split("\\").join("/")),
    );
    const own = files.filter((file) =>
      readFileSync(join(REPO, file), "utf8")
        .split("\n")
        .some((line) => !/^\s*(\*|\/\/)/.test(line) && /process\.argv\[1\]/.test(line) && !/\bisEntryPoint\(import\.meta\.url, process\.argv\[1\]\)/.test(line)),
    );
    expect(own).toEqual([]);
    const copies = files.filter((file) => /function \w+\(moduleUrl/.test(readFileSync(join(REPO, file), "utf8")));
    expect(copies).toEqual(["src/core/entry-point.ts"]);
  });
});

describe("each gate runs when started as a script", () => {
  for (const [script, ran] of GATES) {
    it(`${script} by its own path`, { timeout: 60_000 }, () => {
      const { out, detail } = run(join(REPO, "scripts", script));
      expect(out, detail).toMatch(ran);
    });

    it.skipIf(!POSIX)(`${script} through a symlinked directory`, { timeout: 60_000 }, () => {
      const dir = mkdtempSync(join(tmpdir(), "gate entry "));
      try {
        symlinkSync(REPO, join(dir, "repo"), "dir");
        const { out, detail } = run(join(dir, "repo", "scripts", script));
        expect(out, detail).toMatch(ran);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
