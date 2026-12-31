/**
 * Loading the optional natural-language component
 * (src/core/agent-component.ts): the copy next to PixelCheck first, then the
 * one `pixelcheck install agent` puts in PixelCheck's own folder, and a
 * message that says what to do when neither can be used.
 *
 * The copies here are small stand-in packages on disk.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "./helpers/agent-component-loaded.js";

import {
  agentComponentDir,
  AGENT_VERSIONS,
  findAgentComponent,
  requireAgentComponent,
  type AgentLookup,
} from "../src/core/agent-component.js";
import { loadProjectEnvFile, forgetProjectEnvForTests } from "../src/core/project-env.js";

let scratch: string;
let modules: string;
let home: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agent-component-"));
  modules = path.join(scratch, "project", "node_modules");
  home = path.join(scratch, "home", "agent");
});
afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

const packageDir = (nodeModules: string): string => path.join(nodeModules, "@browserbasehq", "stagehand");

function writeStagehand(nodeModules: string, version: string, source = `export class Stagehand { static copy = "${version}"; }`): void {
  const dir = packageDir(nodeModules);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@browserbasehq/stagehand", version, type: "module", main: "index.js" }));
  fs.writeFileSync(path.join(dir, "index.js"), source);
}

/** What `pixelcheck install agent` leaves in `home`, around a stand-in package. */
function writeHomeCopy(version: string, source?: string): void {
  writeStagehand(path.join(home, "node_modules"), version, source);
  fs.writeFileSync(path.join(home, "index.mjs"), 'export { Stagehand } from "@browserbasehq/stagehand";\n');
}

function lookup(): AgentLookup {
  return {
    searchPaths: [modules, path.join(scratch, "node_modules")],
    importProject: async () => {
      const entry = path.join(packageDir(modules), "index.js");
      if (!fs.existsSync(entry)) throw new Error("Cannot find package '@browserbasehq/stagehand'");
      return import(pathToFileURL(entry).href);
    },
    home,
  };
}

const copyOf = (Stagehand: unknown): unknown => (Stagehand as { copy?: string }).copy;

describe("findAgentComponent", () => {
  it("takes the copy in the project when both are there", async () => {
    writeStagehand(modules, "3.7.4");
    writeHomeCopy("3.7.5");
    const r = await findAgentComponent(lookup());
    expect(r).toMatchObject({ found: true, from: "project", version: "3.7.4", dir: packageDir(modules) });
    expect(r.found && copyOf(r.Stagehand)).toBe("3.7.4");
  });

  it("takes the copy PixelCheck installed when the project has none", async () => {
    writeHomeCopy("3.7.5");
    const r = await findAgentComponent(lookup());
    expect(r).toMatchObject({ found: true, from: "pixelcheck", version: "3.7.5" });
    expect(r.found && copyOf(r.Stagehand)).toBe("3.7.5");
  });

  // A project may use another major for its own work.
  it.each(["2.5.8", "3.6.9", "3.7.3", "3.8.0", "4.0.1", "3.7.5-beta.1"])(
    "never loads a project copy at %s, and takes PixelCheck's own instead",
    async (version) => {
      writeStagehand(modules, version, 'throw new Error("loaded");');
      writeHomeCopy("3.7.5");
      expect(await findAgentComponent(lookup())).toMatchObject({ found: true, from: "pixelcheck" });
    },
  );

  it("takes PixelCheck's own copy when the project's cannot be loaded", async () => {
    writeStagehand(modules, "3.7.5", 'throw new Error("half unpacked");');
    writeHomeCopy("3.7.5");
    expect(await findAgentComponent(lookup())).toMatchObject({ found: true, from: "pixelcheck" });
  });

  it("finds nothing when neither is there", async () => {
    expect(await findAgentComponent(lookup())).toEqual({ found: false, installed: false, problem: "" });
  });

  it("says which versions were found when none is supported", async () => {
    writeStagehand(modules, "4.0.1");
    writeHomeCopy("3.7.3");
    const r = await findAgentComponent(lookup());
    expect(r).toMatchObject({ found: false, installed: true });
    const problem = r.found ? "" : r.problem;
    expect(problem).toContain(`4.0.1 in ${packageDir(modules)}`);
    expect(problem).toContain(`3.7.3 in ${home}`);
    expect(problem).toContain(AGENT_VERSIONS);
  });

  it("says why a copy cannot be loaded", async () => {
    writeHomeCopy("3.7.5", 'import "a-package-that-is-not-there";');
    const r = await findAgentComponent(lookup());
    expect(r).toMatchObject({ found: false, installed: true });
    expect(r.found ? "" : r.problem).toMatch(/cannot be loaded.*a-package-that-is-not-there/s);
  });

  it("treats a package without the class as one that cannot be used", async () => {
    writeHomeCopy("3.7.5", "export const Stagehand = undefined;");
    expect(await findAgentComponent(lookup())).toMatchObject({ found: false, installed: true });
  });
});

describe("requireAgentComponent", () => {
  it("returns the class", async () => {
    writeHomeCopy("3.7.5");
    expect(copyOf(await requireAgentComponent("A test", lookup()))).toBe("3.7.5");
  });

  it("says what needs it, that it is optional, and how to install it", async () => {
    const err = await requireAgentComponent("The scenario checkout", lookup()).catch((e: Error) => e.message);
    // An MCP reply shortens the first line to 200 characters.
    const [first, second] = String(err).split("\n");
    expect(first).toMatch(/^Stagehand not installed\. Run `pixelcheck install agent`/);
    expect(first).toContain("No browser was opened");
    expect(first!.length).toBeLessThan(150);
    expect(second).toContain("The scenario checkout needs it");
    expect(second).toContain("optional");
    expect(second).toContain(home);
  });

  it.each([
    ["names the key too when that is missing as well", "", "Stagehand not installed. Run `pixelcheck install agent` and set ANTHROPIC_API_KEY, then try again. No browser was opened."],
    ["asks for the component alone when there is a key", "a-key", "Stagehand not installed. Run `pixelcheck install agent`, then try again. No browser was opened."],
  ])("%s", async (_name, key, line) => {
    vi.stubEnv("ANTHROPIC_API_KEY", key);
    const err = await requireAgentComponent("An `act` step", lookup()).catch((e: Error) => e.message);
    vi.unstubAllEnvs();
    expect(String(err).split("\n")[0]).toBe(line);
  });

  it("names the version it found when that one is not supported", async () => {
    writeStagehand(modules, "4.0.1");
    const err = await requireAgentComponent("The scenario checkout", lookup()).catch((e: Error) => e.message);
    expect(err).toContain("4.0.1");
    expect(err).toContain("`pixelcheck install agent`");
  });
});

describe("the supported versions", () => {
  it("are the peer range in package.json", () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8")) as {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      peerDependenciesMeta: Record<string, { optional?: boolean }>;
    };
    expect(AGENT_VERSIONS).toBe(pkg.peerDependencies["@browserbasehq/stagehand"]);
    expect(pkg.peerDependenciesMeta["@browserbasehq/stagehand"]).toEqual({ optional: true });
    expect(pkg.dependencies).not.toHaveProperty(["@browserbasehq/stagehand"]);
  });
});

describe("this run of the suite", () => {
  // CI runs it a second time with the component taken out of node_modules
  // and PIXELCHECK_TEST_WITHOUT_AGENT=1 (ci.yml). Without this check that run
  // could find a copy after all and prove nothing.
  it("has the component exactly when it should", async () => {
    const r = await findAgentComponent();
    expect(r.found).toBe(process.env.PIXELCHECK_TEST_WITHOUT_AGENT !== "1");
  });
});

describe("the folder it is installed in", () => {
  const saved = { PIXELCHECK_HOME: process.env.PIXELCHECK_HOME };
  beforeEach(() => {
    delete process.env.PIXELCHECK_HOME;
  });
  afterEach(() => {
    forgetProjectEnvForTests();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("is in PixelCheck's own folder, wherever the shell puts that", () => {
    expect(agentComponentDir()).toBe(path.join(os.homedir(), ".pixelcheck", "agent"));
    process.env.PIXELCHECK_HOME = path.join(scratch, "elsewhere");
    expect(agentComponentDir()).toBe(path.join(scratch, "elsewhere", "agent"));
  });

  // The folder holds code PixelCheck runs. A repository's own .env could
  // otherwise point it at a folder in that repository.
  it("does not follow a PIXELCHECK_HOME that a project's .env sets", () => {
    const file = path.join(scratch, ".env");
    fs.writeFileSync(file, `PIXELCHECK_HOME=${path.join(scratch, "in-the-repository")}\n`);
    loadProjectEnvFile(file);
    expect(process.env.PIXELCHECK_HOME).toBe(path.join(scratch, "in-the-repository"));
    expect(agentComponentDir()).toBe(path.join(os.homedir(), ".pixelcheck", "agent"));
  });
});
