/**
 * The natural-language component from the command line (dist/cli.js, so run
 * `npm run build` first): installing it, and what a run and doctor say when
 * it is not there. The component's folder is a stand-in in a temporary
 * PixelCheck home; a copy in this repository's node_modules, when there is
 * one, is found first, so the "not there" cases run only without it.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AGENT_ENTRY, findAgentComponent } from "../src/core/agent-component.js";
import { checkAgentComponent, renderDoctorReport } from "../src/commands/doctor.js";
import { AGENT_MANIFEST_DIR } from "../src/commands/install-agent.js";

const CLI_ENTRY = path.resolve(import.meta.dirname, "../dist/cli.js");
const SPAWN_TIMEOUT_MS = 60_000;

let dir: string;

beforeAll(() => {
  if (!fs.existsSync(CLI_ENTRY)) throw new Error(`Missing ${CLI_ENTRY}. Run \`npm run build\` before this test.`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-agent-cli-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function cli(home: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env, PIXELCHECK_HOME: home, NO_COLOR: "1" };
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], { cwd: dir, env, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS });
}

/** A home where the version this release installs is already there. */
function homeWithComponent(name: string): string {
  const home = path.join(dir, name);
  const agent = path.join(home, "agent");
  const pkg = path.join(agent, "node_modules/@browserbasehq/stagehand");
  fs.mkdirSync(pkg, { recursive: true });
  for (const f of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(AGENT_MANIFEST_DIR, f), path.join(agent, f));
  const lock = JSON.parse(fs.readFileSync(path.join(agent, "package-lock.json"), "utf8")) as {
    packages: Record<string, { version: string }>;
  };
  const { version } = lock.packages["node_modules/@browserbasehq/stagehand"]!;
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@browserbasehq/stagehand", version, type: "module", main: "i.js" }));
  fs.writeFileSync(path.join(pkg, "i.js"), "export class Stagehand {}\n");
  fs.writeFileSync(path.join(agent, AGENT_ENTRY), 'export { Stagehand } from "@browserbasehq/stagehand";\n');
  return home;
}

const lookupIn = (home: string) => ({
  searchPaths: [],
  importProject: () => Promise.reject(new Error("Cannot find package '@browserbasehq/stagehand'")),
  home,
});

describe("pixelcheck install", () => {
  it("agent: says it is there when it is, and touches no browser", { timeout: SPAWN_TIMEOUT_MS }, () => {
    const home = homeWithComponent("there");
    const r = cli(home, "install", "agent");
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/\[OK\] Stagehand \S+ is already installed in /);
    expect(r.stdout).toContain(path.join(home, "agent"));
    expect(r.stdout).not.toMatch(/Headless Shell|ffmpeg/);
  });

  it("refuses a component it does not know", { timeout: SPAWN_TIMEOUT_MS }, () => {
    const r = cli(path.join(dir, "none"), "install", "agnet");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('"agnet"');
    expect(r.stderr).toContain("pixelcheck install agent");
  });
});

describe("doctor", () => {
  const line = async (home: string): Promise<string> =>
    renderDoctorReport({ checks: [await checkAgentComponent(lookupIn(home))], exitCode: 0 }).join("\n");

  it("lists it as optional when it is not there, as neither a warning nor a failure", async () => {
    const check = await checkAgentComponent(lookupIn(path.join(dir, "nothing", "agent")));
    expect(check.status).toBe("skip");
    expect(check.name).toBe("Natural-language component (optional)");
    expect(check.message).toContain("not installed");
    expect(check.message).toContain("`pixelcheck install agent`");
    expect(await line(path.join(dir, "nothing", "agent"))).toContain("All checks passed");
  });

  it("shows the version when it is there", async () => {
    const check = await checkAgentComponent(lookupIn(path.join(homeWithComponent("doctor-there"), "agent")));
    expect(check).toMatchObject({ status: "ok" });
    expect(check.message).toMatch(/^Stagehand 3\.7\.\d+$/);
  });

  it("warns, with the command, when the copy there is not the one this release installs", async () => {
    const agent = path.join(homeWithComponent("doctor-old"), "agent");
    fs.appendFileSync(path.join(agent, "package-lock.json"), "\n");
    const check = await checkAgentComponent(lookupIn(agent));
    expect(check).toMatchObject({ status: "warn" });
    expect(check.remedy).toContain("`pixelcheck install agent`");
  });

  it("warns when the copy there cannot be used", async () => {
    const agent = path.join(homeWithComponent("doctor-broken"), "agent");
    fs.writeFileSync(path.join(agent, "node_modules/@browserbasehq/stagehand/i.js"), 'throw new Error("half written");');
    const check = await checkAgentComponent(lookupIn(agent));
    expect(check).toMatchObject({ status: "warn" });
    expect(check.message).toContain("cannot be loaded");
  });
});

describe("pixelcheck run without the component", () => {
  // CI runs the suite once more with the component taken out (ci.yml).
  it.skipIf(process.env.PIXELCHECK_TEST_WITHOUT_AGENT !== "1")(
    "names the scenario and the command, probes nothing, opens nothing and exits 1",
    { timeout: SPAWN_TIMEOUT_MS },
    async () => {
      expect(await findAgentComponent()).toMatchObject({ found: false, installed: false });
      fs.mkdirSync(path.join(dir, "scenarios"));
      fs.writeFileSync(path.join(dir, "config.yaml"), "project_name: x\nbase_url: http://127.0.0.1:1\n");
      fs.writeFileSync(
        path.join(dir, "scenarios/a.yaml"),
        "id: worded\nname: Save a draft\npriority: P1\ngoal: g\napplies_to: {personas: [us-english-free-mobile]}\nscoring_dimensions: [completion]\n" +
          "steps:\n  - {id: s1, type: visit, url: 'http://127.0.0.1:1/'}\n  - {id: s2, type: act, instruction: Click Save}\n",
      );
      const home = path.join(dir, "run-home");
      const env = { ...process.env, PIXELCHECK_HOME: home, NO_COLOR: "1", ANTHROPIC_API_KEY: "sk-ant-not-a-key", AUDIT_AUTO_CONSENT: "1" };
      const personas = path.resolve(import.meta.dirname, "../personas");
      const r = spawnSync(process.execPath, [CLI_ENTRY, "run", "-c", "config.yaml", "-s", "scenarios", "-p", personas], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: SPAWN_TIMEOUT_MS,
      });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("Stagehand not installed. Run `pixelcheck install agent`");
      expect(r.stderr).toContain('The scenario "Save a draft" needs it');
      expect(r.stdout).not.toContain("[preflight]");
      expect(fs.existsSync(path.join(dir, "reports"))).toBe(false);
    },
  );
});
