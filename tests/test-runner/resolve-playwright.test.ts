/**
 * The project's own Playwright runs its tests; only a project without one
 * gets the copy PixelCheck ships.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runnerPreload } from "../../src/core/test-runner/module-hook.js";
import { resolvePlaywright } from "../../src/core/test-runner/resolve-playwright.js";
import { writeFile } from "./fake-project.js";

const shipped = path.resolve("node_modules/playwright");
const shippedVersion = (JSON.parse(fs.readFileSync(path.join(shipped, "package.json"), "utf8")) as { version: string }).version;

let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "resolve-playwright-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function install(where: string, name: string, manifest: Record<string, unknown>): string {
  const pkg = path.join(where, "node_modules", name);
  writeFile(pkg, "package.json", JSON.stringify({ name, ...manifest }));
  return pkg;
}

const WITH_RUNNER = {
  bin: { playwright: "cli.js" },
  exports: { ".": { import: "./index.mjs", require: "./index.js" }, "./test": { import: "./test.mjs", require: "./test.js" } },
};

describe("which Playwright runs a project's tests", () => {
  it("is the project's own @playwright/test, whatever its version, with nothing redirected", () => {
    const own = install(dir, "@playwright/test", { version: "1.40.0", bin: { playwright: "cli.js" } });
    expect(resolvePlaywright(dir)).toEqual({ from: "project", version: "1.40.0", cli: path.join(own, "cli.js"), aliases: {} });
  });

  it("is found in a folder above the project, as an import would find it", () => {
    install(dir, "@playwright/test", { version: "1.50.0", bin: { playwright: "cli.js" } });
    const inner = path.join(dir, "packages", "shop");
    fs.mkdirSync(inner, { recursive: true });
    expect(resolvePlaywright(inner)).toMatchObject({ from: "project", version: "1.50.0" });
  });

  it("is the project's own playwright when only that is installed", () => {
    const own = install(dir, "playwright", { version: "1.55.0", ...WITH_RUNNER });
    const found = resolvePlaywright(dir);
    expect(found).toMatchObject({ from: "project", version: "1.55.0", cli: path.join(own, "cli.js") });
    expect(fileURLToPath(found.aliases["@playwright/test"]!.import)).toBe(path.join(own, "test.mjs"));
  });

  it("is PixelCheck's when the project has none, and the three names lead there", () => {
    const found = resolvePlaywright(dir);
    expect(found).toMatchObject({ from: "pixelcheck", version: shippedVersion });
    expect(Object.keys(found.aliases).sort()).toEqual(["@playwright/test", "playwright", "playwright/test"]);
    for (const alias of Object.values(found.aliases)) {
      for (const url of [alias.import, alias.require]) expect(fs.existsSync(fileURLToPath(url)), url).toBe(true);
    }
    expect(fs.existsSync(found.cli)).toBe(true);
  });

  it("is PixelCheck's when the project's playwright is too old to have a test runner", () => {
    install(dir, "playwright", { version: "1.20.0", bin: { playwright: "cli.js" } });
    expect(resolvePlaywright(dir)).toMatchObject({ from: "pixelcheck", version: shippedVersion });
  });

  it("is PixelCheck's when the project only has it through PixelCheck", () => {
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.symlinkSync(shipped, path.join(dir, "node_modules", "playwright"), "junction");
    expect(resolvePlaywright(dir)).toMatchObject({ from: "pixelcheck", version: shippedVersion });
  });

  it("is PixelCheck's when the project's install is broken", () => {
    writeFile(path.join(dir, "node_modules", "@playwright", "test"), "package.json", "{ not json");
    expect(resolvePlaywright(dir)).toMatchObject({ from: "pixelcheck" });
  });
});

describe("what the runner loads first", () => {
  const source = (url: string): string => decodeURIComponent(url.slice(url.indexOf(",") + 1));

  it("redirects imports only when there is something to redirect", () => {
    const none = source(runnerPreload({}));
    expect(none).not.toContain("registerHooks");
    expect(none).toContain("process.ppid");
    const some = source(runnerPreload(resolvePlaywright(dir).aliases));
    expect(some).toContain("registerHooks");
    expect(some).toContain("process.ppid");
  });
});
