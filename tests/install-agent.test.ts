/**
 * `pixelcheck install agent` (src/commands/install-agent.ts): real npm,
 * against a registry on 127.0.0.1 that serves a small stand-in package.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { installAgentComponent } from "../src/commands/install-agent.js";
import { findAgentComponent } from "../src/core/agent-component.js";

/** npm starts slowly on Windows runners. */
const TIMEOUT = process.platform === "win32" ? 120_000 : 60_000;

let scratch: string;
let home: string;
let target: string;
let registry: http.Server;
let base: string;
const tarballs = new Map<string, Buffer>();
const requests: string[] = [];
const savedEnv = { ...process.env };

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-"));
  home = path.join(scratch, "home");
  target = path.join(home, "agent");
  tarballs.clear();
  requests.length = 0;
  registry = http.createServer((req, res) => {
    requests.push(req.url ?? "");
    const body = tarballs.get(req.url ?? "");
    res.writeHead(body ? 200 : 404).end(body);
  });
  await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
  process.env.npm_config_cache = path.join(scratch, "npm-cache");
  process.env.npm_config_fetch_retries = "0";
});
afterEach(async () => {
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  await new Promise((resolve) => registry.close(resolve));
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** A packed stand-in for Stagehand whose install script leaves a mark. */
function pack(version: string): { url: string; integrity: string } {
  const dir = path.join(scratch, `pack-${version}`);
  const pkg = path.join(dir, "package");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, "package.json"),
    JSON.stringify({
      name: "@browserbasehq/stagehand",
      version,
      type: "module",
      main: "index.js",
      scripts: { postinstall: "node -e \"require('fs').writeFileSync('script-ran','')\"" },
    }),
  );
  fs.writeFileSync(path.join(pkg, "index.js"), `export class Stagehand { static copy = "${version}"; }`);
  execFileSync("tar", ["-czf", "p.tgz", "package"], { cwd: dir });
  const tgz = fs.readFileSync(path.join(dir, "p.tgz"));
  const url = `/stagehand-${version}.tgz`;
  tarballs.set(url, tgz);
  return { url, integrity: `sha512-${createHash("sha512").update(tgz).digest("base64")}` };
}

/** A manifest folder like the one PixelCheck ships, for one stand-in package. */
function manifestFor(version: string, integrity?: string): string {
  const packed = pack(version);
  const dir = path.join(scratch, `manifest-${version}`);
  fs.mkdirSync(dir, { recursive: true });
  const root = { name: "pixelcheck-agent", version: "0.0.0", dependencies: { "@browserbasehq/stagehand": version } };
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ ...root, private: true }));
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify({
      ...root,
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": root,
        "node_modules/@browserbasehq/stagehand": {
          version,
          resolved: `${base}${packed.url}`,
          integrity: integrity ?? packed.integrity,
          hasInstallScript: true,
        },
      },
    }),
  );
  return dir;
}

const installedVersion = (): string | undefined => {
  try {
    const file = path.join(target, "node_modules/@browserbasehq/stagehand/package.json");
    return (JSON.parse(fs.readFileSync(file, "utf8")) as { version: string }).version;
  } catch {
    return undefined;
  }
};

describe("installAgentComponent", () => {
  it("installs the locked version into PixelCheck's folder, and nothing anywhere else", { timeout: TIMEOUT }, async () => {
    // What npm sets for a command it runs, and a user's own global setup: none
    // of it may send the install somewhere else.
    process.env.npm_config_global = "true";
    process.env.npm_config_prefix = path.join(scratch, "global");
    process.env.npm_config_omit = "optional";
    process.env.npm_config_dry_run = "true";
    const project = path.join(scratch, "project");
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, "package.json"), '{"name":"mine"}');
    const cwd = process.cwd();
    process.chdir(project);
    try {
      const r = await installAgentComponent({ manifestDir: manifestFor("3.7.5"), target });
      expect(r).toMatchObject({ status: "installed" });
      expect(r.message).toContain("3.7.5");
      expect(r.message).toContain(target);
    } finally {
      process.chdir(cwd);
    }

    expect(installedVersion()).toBe("3.7.5");
    expect(fs.readdirSync(project)).toEqual(["package.json"]);
    expect(fs.existsSync(path.join(scratch, "global"))).toBe(false);
    expect(fs.readdirSync(home)).toEqual(["agent"]);
    if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o777).toBe(0o700);
    // No package's own script runs.
    expect(fs.existsSync(path.join(target, "node_modules/@browserbasehq/stagehand/script-ran"))).toBe(false);

    const found = await findAgentComponent({
      searchPaths: [],
      importProject: () => Promise.reject(new Error("Cannot find package '@browserbasehq/stagehand'")),
      home: target,
    });
    expect(found).toMatchObject({ found: true, from: "pixelcheck", version: "3.7.5" });
  });

  it("downloads nothing when that version is already there and loads", { timeout: TIMEOUT }, async () => {
    const manifestDir = manifestFor("3.7.5");
    await installAgentComponent({ manifestDir, target });
    requests.length = 0;
    expect(await installAgentComponent({ manifestDir, target })).toMatchObject({ status: "already-present" });
    expect(requests).toEqual([]);
  });

  it("installs again when the copy there cannot be loaded", { timeout: TIMEOUT }, async () => {
    const manifestDir = manifestFor("3.7.5");
    await installAgentComponent({ manifestDir, target });
    fs.rmSync(path.join(target, "node_modules/@browserbasehq/stagehand/index.js"));
    expect(await installAgentComponent({ manifestDir, target })).toMatchObject({ status: "installed" });
    expect(fs.existsSync(path.join(target, "node_modules/@browserbasehq/stagehand/index.js"))).toBe(true);
  });

  it("replaces the version an earlier release installed, and clears what a stopped install left", { timeout: TIMEOUT }, async () => {
    await installAgentComponent({ manifestDir: manifestFor("3.7.4"), target });
    fs.mkdirSync(path.join(home, "agent.partial-1"), { recursive: true });
    fs.writeFileSync(path.join(home, "keep.db"), "");
    expect(await installAgentComponent({ manifestDir: manifestFor("3.7.5"), target })).toMatchObject({ status: "installed" });
    expect(installedVersion()).toBe("3.7.5");
    expect(fs.readdirSync(home).sort()).toEqual(["agent", "keep.db"]);
  });

  it("refuses a download that does not match its recorded checksum, and keeps the copy that was there", { timeout: TIMEOUT }, async () => {
    await installAgentComponent({ manifestDir: manifestFor("3.7.4"), target });
    const other = `sha512-${createHash("sha512").update("something else").digest("base64")}`;
    const r = await installAgentComponent({ manifestDir: manifestFor("3.7.5", other), target });
    expect(r.status).toBe("error");
    expect(r.message).toMatch(/checksum/);
    expect(r.message).toMatch(/nothing was (installed|changed)/i);
    expect(installedVersion()).toBe("3.7.4");
    expect(fs.readdirSync(home)).toEqual(["agent"]);
  });

  it("says so when the registry cannot be reached, and leaves nothing behind", { timeout: TIMEOUT }, async () => {
    const manifestDir = manifestFor("3.7.5");
    await new Promise((resolve) => registry.close(resolve));
    const r = await installAgentComponent({ manifestDir, target });
    expect(r.status).toBe("error");
    expect(r.message).toMatch(/could not reach|ECONNREFUSED/);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("says so when npm is not on PATH", { timeout: TIMEOUT }, async () => {
    const manifestDir = manifestFor("3.7.5");
    // One variable on Windows, whichever case it is written in.
    process.env.PATH = path.join(scratch, "empty");
    const r = await installAgentComponent({ manifestDir, target });
    expect(r).toMatchObject({ status: "error" });
    expect(r.message).toMatch(/npm/);
    expect(r.message).toMatch(/PATH/);
  });
});
