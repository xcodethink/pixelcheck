/**
 * `pixelcheck install agent` when npm does not do what it should. A stand-in
 * npm on PATH says and leaves what each case needs; nothing is downloaded.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const moves = vi.hoisted(() => ({ refuse: undefined as ((from: string) => boolean) | undefined }));
vi.mock("../src/core/browser-install.js", async (original) => {
  const real = await original<typeof import("../src/core/browser-install.js")>();
  return {
    ...real,
    renameFolder: async (from: string, to: string) => {
      if (moves.refuse?.(from)) throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      return real.renameFolder(from, to);
    },
  };
});

import { installAgentComponent } from "../src/commands/install-agent.js";

const windows = process.platform === "win32";
const LOADS = 'export class Stagehand {}';
let root: string;
let target: string;
let manifestDir: string;
let bin: string;

/** Put an npm on PATH that runs `script` in the folder it installs into. */
function npm(script: string, mode = 0o755): void {
  const file = path.join(bin, "stand-in.mjs");
  fs.writeFileSync(file, `import fs from "node:fs";\n${script}\n`);
  if (windows) fs.writeFileSync(path.join(bin, "npm.cmd"), `@"${process.execPath}" "${file}" %*\r\n`);
  else fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`, { mode });
}
/** What npm leaves when it worked: a package that can be loaded, of `version`. */
const installs = (version: string): string => `
  fs.mkdirSync("node_modules/@browserbasehq/stagehand", { recursive: true });
  fs.writeFileSync("node_modules/@browserbasehq/stagehand/package.json", JSON.stringify({ name: "@browserbasehq/stagehand", version: "${version}", type: "module", main: "index.js" }));
  fs.writeFileSync("node_modules/@browserbasehq/stagehand/index.js", ${JSON.stringify(LOADS)});`;

/** A copy that is there already, from another release. */
function earlierCopy(): void {
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, "mark"), "earlier");
}
const files = (): string[] => fs.readdirSync(path.dirname(target)).filter((name) => !name.endsWith(".lock"));

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "install-npm-"));
  bin = path.join(root, "bin");
  manifestDir = path.join(root, "manifest");
  target = path.join(root, "home", "agent");
  fs.mkdirSync(bin);
  fs.mkdirSync(manifestDir);
  fs.writeFileSync(path.join(manifestDir, "package.json"), "{}");
  fs.writeFileSync(path.join(manifestDir, "package-lock.json"), JSON.stringify({ packages: { "": {}, "node_modules/@browserbasehq/stagehand": { version: "3.7.5" } } }));
  vi.stubEnv("PATH", bin);
});
afterEach(() => {
  moves.refuse = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

describe("npm fails", () => {
  it("and its own words are given, without its prefixes and the place of its log", async () => {
    npm(`console.error(["npm error code ENOSPC", "npm ERR! nospc no space left on device", "", "npm error A complete log of this run can be found in: /home/me/.npm/_logs/x.log"].join("\\n")); process.exit(1);`);
    const result = await installAgentComponent({ target, manifestDir });
    expect(result).toEqual({
      status: "error",
      message: "Could not install the natural-language component: npm failed: code ENOSPC; nospc no space left on device. Nothing was installed.",
    });
    expect(files()).toEqual([]);
  });

  it("without a word, and that is said too", async () => {
    npm("process.exit(7);");
    expect((await installAgentComponent({ target, manifestDir })).message).toContain("npm failed: no output.");
  });

  it.skipIf(windows)("to start, and the reason is not taken for npm missing", async () => {
    npm("", 0o644);
    const { status, message } = await installAgentComponent({ target, manifestDir });
    expect(status).toBe("error");
    expect(message).toMatch(/npm could not be started: .*EACCES/);
    expect(message).not.toContain("not found on PATH");
  });
});

describe("the copy that was there", () => {
  beforeEach(earlierCopy);
  const kept = (): string => fs.readFileSync(path.join(target, "mark"), "utf8");

  it("stays when npm says it worked but what it installed cannot be loaded", async () => {
    npm("process.exit(0);");
    const { message } = await installAgentComponent({ target, manifestDir });
    expect(message).toBe("Could not install the natural-language component: the installed copy cannot be loaded. Nothing was changed: the copy that was there stays.");
    expect(kept()).toBe("earlier");
    expect(files()).toEqual(["agent"]);
  });

  it("is put back when the new one cannot be moved into its place", async () => {
    npm(installs("3.7.5"));
    moves.refuse = (from) => from.includes(".partial-");
    const { status, message } = await installAgentComponent({ target, manifestDir });
    expect(status).toBe("error");
    expect(message).toContain("EPERM");
    expect(message).toContain("the copy that was there stays");
    expect(kept()).toBe("earlier");
    expect(files()).toEqual(["agent"]);
  });

  it("is replaced as a whole when all goes well", async () => {
    npm(installs("3.7.5"));
    expect(await installAgentComponent({ target, manifestDir })).toMatchObject({ status: "installed" });
    expect(fs.existsSync(path.join(target, "mark"))).toBe(false);
    expect(files()).toEqual(["agent"]);
  });
});

it("a first install that cannot be moved into place leaves nothing", async () => {
  npm(installs("3.7.5"));
  moves.refuse = (from) => from.includes(".partial-");
  const { message } = await installAgentComponent({ target, manifestDir });
  expect(message).toContain("EPERM");
  expect(message).toContain("Nothing was installed.");
  expect(files()).toEqual([]);
});

it("goes into PixelCheck's folder, and says so when that cannot be made", async () => {
  npm("process.exit(1);");
  vi.stubEnv("PIXELCHECK_HOME", path.join(root, "own"));
  const lines: string[] = [];
  await installAgentComponent({ onProgress: (line) => lines.push(line) });
  expect(lines[0]).toContain(`into ${path.join(root, "own")}`);

  fs.writeFileSync(path.join(root, "a file"), "");
  vi.stubEnv("PIXELCHECK_HOME", path.join(root, "a file"));
  const { status, message } = await installAgentComponent();
  expect(status).toBe("error");
  expect(message).toMatch(/Could not install the natural-language component: .*(ENOTDIR|EEXIST|ENOENT)/);
});
