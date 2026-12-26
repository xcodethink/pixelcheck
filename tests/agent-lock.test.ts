/**
 * What `pixelcheck install agent` installs (agent-component/): the versions
 * this repository tests with, each pinned by checksum. After a change to
 * Stagehand, zod or the overrides, run `npm run agent:lock`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { AGENT_MANIFEST_DIR } from "../src/commands/install-agent.js";
import { agentManifest, type Lockfile } from "../scripts/update-agent-lock.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const readJson = <T>(...parts: string[]): T => JSON.parse(fs.readFileSync(path.join(...parts), "utf8")) as T;

const rootPackage = readJson<{ overrides?: unknown; files: string[]; scripts: Record<string, string> }>(ROOT, "package.json");
const rootLock = readJson<Lockfile>(ROOT, "package-lock.json");
const agentLock = readJson<Lockfile>(AGENT_MANIFEST_DIR, "package-lock.json");
const locked = Object.entries(agentLock.packages).filter(([where]) => where !== "");

describe("the component's lockfile", () => {
  it("is in the published package", () => {
    expect(rootPackage.files).toContain(`${path.basename(AGENT_MANIFEST_DIR)}/`);
  });

  it("is for the versions the repository's own lockfile holds", () => {
    const manifest = readJson<Record<string, unknown>>(AGENT_MANIFEST_DIR, "package.json");
    expect(manifest).toEqual(agentManifest(rootPackage, rootLock));
    expect(agentLock.packages[""]?.dependencies).toEqual(manifest.dependencies);
  });

  it("takes every package from the tree the repository tests and audits", () => {
    const tested = new Set(Object.values(rootLock.packages).map((p) => p.integrity));
    expect(locked.length).toBeGreaterThan(100);
    expect(locked.filter(([, p]) => !tested.has(p.integrity)).map(([where]) => where)).toEqual([]);
  });

  it("pins every package by SHA-512, from the npm registry", () => {
    for (const [where, p] of locked) {
      expect(p.integrity, where).toMatch(/^sha512-/);
      expect(p.resolved, where).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(p.link, where).toBeUndefined();
    }
  });

  it("holds only licences the repository allows", () => {
    // `npm run license:check` reads installed production packages, which the
    // component is not among.
    const allowed = /--onlyAllow \\?"([^"\\]+)\\?"/.exec(rootPackage.scripts["license:check"]!)![1]!.split(";");
    const refused = locked.filter(([, p]) => !allowed.includes(p.license ?? "")).map(([where, p]) => `${where}: ${p.license}`);
    expect(refused).toEqual([]);
  });
});
