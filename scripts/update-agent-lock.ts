#!/usr/bin/env tsx
/**
 * Regenerate `agent-component/`: the manifest and lockfile that
 * `pixelcheck install agent` installs the natural-language component from.
 *
 *   npm run agent:lock
 *
 * The versions are the ones this repository's own lockfile holds, which are
 * the ones its tests run against and its dependency audit covers. Run it
 * after a change to `@browserbasehq/stagehand`, `zod` or `overrides`;
 * tests/agent-lock.test.ts fails until it has been run.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { isEntryPoint } from "../src/core/entry-point.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface LockEntry {
  version?: string;
  resolved?: string;
  integrity?: string;
  license?: string;
  link?: boolean;
  [key: string]: unknown;
}

export interface Lockfile {
  name: string;
  version: string;
  packages: Record<string, LockEntry>;
  [key: string]: unknown;
}

interface Manifest {
  name: string;
  version: string;
  private: true;
  dependencies: Record<string, string>;
  overrides: unknown;
}

/** The component and the peer it needs, at the exact versions the repository's lockfile holds. */
export function agentManifest(root: { overrides?: unknown }, lock: Lockfile): Manifest {
  const locked = (name: string): string => {
    const version = lock.packages[`node_modules/${name}`]?.version;
    if (!version) throw new Error(`package-lock.json has no ${name}`);
    return version;
  };
  return {
    name: "pixelcheck-agent",
    version: "0.0.0",
    private: true,
    dependencies: {
      "@browserbasehq/stagehand": locked("@browserbasehq/stagehand"),
      zod: locked("zod"),
    },
    overrides: root.overrides ?? {},
  };
}

function main(): void {
  const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));
  const root = readJson(path.join(ROOT, "package.json")) as { overrides?: unknown };
  const lock = readJson(path.join(ROOT, "package-lock.json")) as Lockfile;
  const manifest = agentManifest(root, lock);
  const dir = path.join(ROOT, "agent-component");
  const write = (name: string, value: unknown): void =>
    fs.writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`);

  fs.mkdirSync(dir, { recursive: true });
  write("package.json", manifest);
  // Start from the repository's lockfile, so npm keeps its versions and only
  // drops what the component does not reach.
  const { name, version, dependencies } = manifest;
  write("package-lock.json", { ...lock, name, version, packages: { ...lock.packages, "": { name, version, dependencies } } });
  execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: dir,
    stdio: "inherit",
    // npm is a .cmd shim on Windows, which Node only starts through a shell.
    shell: process.platform === "win32",
  });
}

if (isEntryPoint(import.meta.url, process.argv[1])) main();
