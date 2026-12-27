/**
 * The folders `list_scenarios`, `list_personas` and `audit_url` read are
 * named by the caller, which is an AI client that may be following a page's
 * words. They read the project, the bundled folders and the ones
 * PIXELCHECK_SCENARIO_DIRS names, and say nothing of what is anywhere else.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ALL_TOOLS } from "../src/mcp/server.js";
import { buildCapabilities } from "../src/mcp/tools/list-capabilities.js";
import { auditUrlTool } from "../src/mcp/tools/audit-url.js";
import { listPersonasTool } from "../src/mcp/tools/list-personas.js";
import { listScenariosTool } from "../src/mcp/tools/list-scenarios.js";
import { thrownToolError } from "../src/mcp/server.js";

const PERSONA = `id: u1
display_name: User One
country: JP
language: ja
locale: ja-JP
timezone: Asia/Tokyo
device_class: desktop
payment_tier: free
mental_model: casual user
`;
const SCENARIO = `id: s1
name: One
priority: P1
goal: g
applies_to: { personas: ["*"] }
scoring_dimensions: [completion]
steps:
  - { id: a, type: visit, url: "https://example.com" }
`;

let root: string;
let project: string;
let outside: string;

/** What the client reads: the reply's text blocks, or the reply made of the error, which shortens a long first line. */
async function reply(tool: { name: string; handler: (args: Record<string, unknown>) => Promise<{ content: unknown[] }> }, args: Record<string, unknown>): Promise<string> {
  try {
    return (await tool.handler(args)).content.map((c) => (c as { text: string }).text).join("\n");
  } catch (err) {
    return thrownToolError(tool.name, err).content.map((c) => (c as { text: string }).text).join("\n");
  }
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folder-limits-")));
  project = path.join(root, "project");
  outside = path.join(root, "outside");
  for (const d of [project, outside, path.join(project, "scenarios"), path.join(project, "personas")]) fs.mkdirSync(d);
  for (const [dir, body] of [[path.join(project, "scenarios"), SCENARIO], [path.join(project, "personas"), PERSONA], [outside, SCENARIO], [outside, PERSONA]] as const) {
    fs.writeFileSync(path.join(dir, body === SCENARIO ? "one.yaml" : "user.yaml"), body);
  }
  vi.spyOn(process, "cwd").mockReturnValue(project);
  vi.stubEnv("PIXELCHECK_SCENARIO_DIRS", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

const CASES = [
  ["list_scenarios", listScenariosTool, "scenarios_dir"],
  ["list_personas", listPersonasTool, "personas_dir"],
  ["audit_url", auditUrlTool, "personas_dir"],
] as const;

describe.each(CASES)("%s", (_name, tool, arg) => {
  const ask = (dir: string): Promise<string> => reply(tool, { url: "http://127.0.0.1:9/", [arg]: dir });

  it("does not read a folder outside the project, however it is named, and says which setting allows it", async () => {
    fs.symlinkSync(outside, path.join(project, "link"));
    for (const dir of [outside, "../outside", "./link", path.join(project, "scenarios", "..", "..", "outside"), "/etc"]) {
      const text = await ask(dir);
      // The entry to write, whole, however long the path is.
      expect(text, dir).toContain(`PIXELCHECK_SCENARIO_DIRS=${path.resolve(project, dir)}`);
      expect(text, dir).not.toMatch(/one\.yaml|user\.yaml|\bu1\b|hosts|passwd/);
    }
  });

  it("answers the same for a folder outside that is not there, so it does not tell which exist", async () => {
    const mask = (text: string, dir: string): string => text.replaceAll(dir, "<dir>");
    const missing = path.join(root, "missing");
    expect(mask(await ask(missing), missing)).toBe(mask(await ask(outside), outside));
  });
});

describe("the folders that are read", () => {
  it("are the project's, by default and by name", async () => {
    for (const args of [{}, { scenarios_dir: "scenarios" }, { scenarios_dir: path.join(project, "scenarios") }]) {
      expect(JSON.parse(await reply(listScenariosTool, args))).toEqual(["one.yaml"]);
    }
    for (const args of [{}, { personas_dir: "personas" }]) {
      // Its own first, then the bundled ones.
      const ids = (JSON.parse(await reply(listPersonasTool, args)) as Array<{ id: string }>).map((p) => p.id);
      expect(ids[0]).toBe("u1");
      expect(ids).toContain("us-english-free-mobile");
    }
  });

  it("are the bundled ones", async () => {
    const pkg = path.resolve(__dirname, "..");
    expect(JSON.parse(await reply(listScenariosTool, { scenarios_dir: path.join(pkg, "scenarios") }))).toContain("00-infra-smoke.yaml");
    expect(JSON.parse(await reply(listPersonasTool, { personas_dir: path.join(pkg, "personas") })).length).toBeGreaterThan(5);
  });

  it("are the ones PIXELCHECK_SCENARIO_DIRS names, and what is in them", async () => {
    const other = path.join(root, "other one");
    fs.mkdirSync(path.join(other, "deep"), { recursive: true });
    fs.writeFileSync(path.join(other, "deep", "two.yaml"), SCENARIO);
    vi.stubEnv("PIXELCHECK_SCENARIO_DIRS", [path.join(root, "nowhere"), other].join(path.delimiter));
    expect(JSON.parse(await reply(listScenariosTool, { scenarios_dir: path.join(other, "deep") }))).toEqual(["two.yaml"]);
    expect(await reply(listScenariosTool, { scenarios_dir: outside })).toContain("PIXELCHECK_SCENARIO_DIRS");
    // A name that only starts like an allowed one is another folder.
    fs.mkdirSync(`${other} more`);
    expect(await reply(listScenariosTool, { scenarios_dir: `${other} more` })).toContain("PIXELCHECK_SCENARIO_DIRS");
  });

  it("do not include the whole machine for a server that was started in the root folder", async () => {
    vi.mocked(process.cwd).mockReturnValue(path.parse(project).root);
    expect(await reply(listScenariosTool, { scenarios_dir: outside })).toContain("PIXELCHECK_SCENARIO_DIRS");
    // Without an argument it still answers.
    expect(await reply(listScenariosTool, {})).toContain("no scenarios directory at");
    expect(JSON.parse(await reply(listPersonasTool, {})).length).toBeGreaterThan(5);
  });

  it("are read when a project folder of the default name is missing, as before", async () => {
    fs.rmSync(path.join(project, "personas"), { recursive: true });
    expect(JSON.parse(await reply(listPersonasTool, {})).length).toBeGreaterThan(5);
    fs.rmSync(path.join(project, "scenarios"), { recursive: true });
    expect(await reply(listScenariosTool, {})).toContain("no scenarios directory at");
  });
});

describe("files in them that are something else", () => {
  it.each([
    ["scenarios", listScenariosTool, "one.yaml"],
    ["personas", listPersonasTool, "u1"],
  ] as const)("are counted, not named: %s", async (folder, tool, listed) => {
    const dir = path.join(project, folder);
    fs.writeFileSync(path.join(dir, "db-password.yaml"), "password: hunter2\n");
    fs.writeFileSync(path.join(dir, "broken.yml"), "a: [hunter2\n");
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    const text = await reply(tool, {});
    expect(text).toContain(listed);
    expect(text).toMatch(/\b2 other\b/);
    expect(text).not.toMatch(/db-password|broken|hunter2|notes/);
  });
});

it("list_capabilities names the setting", () => {
  const { env } = buildCapabilities(ALL_TOOLS) as { env: Array<{ name: string }> };
  expect(env.map((e) => e.name)).toContain("PIXELCHECK_SCENARIO_DIRS");
});
