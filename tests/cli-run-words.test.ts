/**
 * What the real command line (dist/cli.js, so run `npm run build` first)
 * says when a command or a run is not what the person meant. Nothing here
 * starts a browser: each run is a dry run or ends before one.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { parse, stringify } from "yaml";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve(import.meta.dirname, "../dist/bin.js");
const SPAWN_TIMEOUT_MS = 30_000;

let dir: string;
beforeAll(() => {
  if (!fs.existsSync(CLI)) throw new Error(`Missing ${CLI}. Run \`npm run build\` before this test.`);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-run-words-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function pixelcheck(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  return pixelcheckGiven("", ...args);
}

/** The same, with `input` on its standard input. */
function pixelcheckGiven(input: string, ...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env, PIXELCHECK_HOME: path.join(dir, "home"), NO_COLOR: "1", FORCE_COLOR: "0" } as NodeJS.ProcessEnv;
  delete env.ANTHROPIC_API_KEY;
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", timeout: SPAWN_TIMEOUT_MS, input });
  return { status, stdout, stderr };
}

/** A project folder with these scenarios, and personas when given. */
function project(name: string, scenarios: object[], personas: object[] = []): string {
  const root = path.join(dir, name);
  const write = (file: string, data: object) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), stringify(data));
  };
  write("config.yaml", { project_name: name, base_url: "https://shop.example" });
  scenarios.forEach((s, i) => write(`scenarios/${i}.yaml`, { name: "Shop", priority: "P1", goal: "Look", ...s }));
  personas.forEach((p, i) => write(`personas/${i}.yaml`, p));
  return name;
}
const steps = [{ id: "open", type: "visit", url: "https://shop.example" }];
const BUNDLED = "uk-english-power-desktop";

describe("a scenario file with a field that is ignored", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("is loaded, and the run says so", () => {
    const folder = project("ignored", [{ id: "shop", applies_to: { personas: [BUNDLED] }, steps: [{ ...steps[0], critcal: true }] }]);
    const { status, stderr } = pixelcheck("run", "--project", folder, "--dry-run", "--no-preflight");
    expect(stderr).toContain('[WARNING] 0.yaml: step "open": `critcal` is not a field of visit and is ignored. Did you mean `critical`?');
    expect(status).toBe(0);
  });
});

describe("a file or folder that an option names", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("is used in place of the one in `--project`", () => {
    const folder = project("whole", [{ id: "shop", applies_to: { personas: [BUNDLED] }, steps }]);
    project("other", [{ id: "other-shop", applies_to: { personas: [BUNDLED] }, steps }]);
    const { status, stdout } = pixelcheck("run", "--project", folder, "--config", "other/config.yaml", "--scenarios", "other/scenarios", "--dry-run", "--no-preflight");
    expect(stdout).toContain("[pixelcheck] other");
    expect(stdout).toContain("other-shop");
    expect(stdout).not.toContain("whole");
    expect(status).toBe(0);
  });

  it("and that is not there, or cannot be read, ends a benchmark with the reason", () => {
    fs.writeFileSync(path.join(dir, "tasks.json"), "[{]");
    for (const [file, reason] of [["taks.json", /There is no benchmark task file or folder .*taks\.json/], ["tasks.json", /tasks\.json is not valid JSON: /]] as const) {
      const { status, stderr } = pixelcheck("benchmark", "--tasks", file);
      expect(stderr).toMatch(reason);
      expect(stderr).not.toMatch(/\n\s+at /);
      expect(status).toBe(1);
    }
  });
});

describe("which personas a project has", { timeout: SPAWN_TIMEOUT_MS }, () => {
  const own = { id: "me", display_name: "Me", country: "US", language: "English", locale: "en-US", timezone: "UTC", device_class: "desktop", payment_tier: "free", mental_model: "a visitor" };

  it("its own and the bundled ones, and the run says how many of each", () => {
    const folder = project("own-personas", [{ id: "shop", applies_to: { personas: ["me", BUNDLED] }, steps }], [own]);
    const { status, stdout } = pixelcheck("run", "--project", folder, "--dry-run", "--no-preflight");
    expect(stdout).toMatch(/Personas loaded: 20 \(1 from .*own-personas[\\/]personas, 19 built in\)/);
    expect(stdout).toContain(`  - shop × me\n  - shop × ${BUNDLED}\n`);
    expect(status).toBe(0);
  });

  it("a folder that `--personas` names and that is not there ends the run, also next to `--project`", () => {
    const folder = project("no-such-personas", [{ id: "shop", applies_to: { personas: [BUNDLED] }, steps }]);
    const tasks = path.join(dir, "tasks.jsonl");
    fs.writeFileSync(tasks, JSON.stringify({ task_id: "t1", intent: "Look", start_url: "https://shop.example", eval: { eval_types: ["string_match"], reference_answers: { must_include: ["x"] } } }));
    for (const command of [["run", "--project", folder, "--dry-run"], ["benchmark", "--tasks", tasks]]) {
      const { status, stderr } = pixelcheck(...command, "--personas", "persnas");
      expect(stderr).toMatch(/--personas: there is no folder .*[\\/]cli-run-words-[^\\/]+[\\/]persnas\. Without this option/);
      expect(status).toBe(1);
    }
    const withoutIt = pixelcheck("run", "--project", folder, "--dry-run", "--no-preflight");
    expect(withoutIt).toMatchObject({ status: 0, stdout: expect.stringContaining("Personas loaded: 19 built in") });
  });

  it("a folder that `--personas` names is used in place of the one in `--project`", () => {
    const folder = project("two-folders", [{ id: "shop", applies_to: { personas: ["me"] }, steps }]);
    project("elsewhere", [], [own]);
    const { status, stdout } = pixelcheck("run", "--project", folder, "--personas", "elsewhere/personas", "--dry-run", "--no-preflight");
    expect(stdout).toContain("  - shop × me\n");
    expect(status).toBe(0);
  });

  it("a persona the scenario does not apply to is answered with the command that works", () => {
    const folder = project("not-applied", [{ id: "shop", applies_to: { personas: ["me"] }, steps }], [own]);
    const { status, stderr } = pixelcheck("run", "--project", folder, "--persona", BUNDLED, "--dry-run");
    expect(stderr).toContain('"shop" applies to me\nRun: pixelcheck run --project not-applied --dry-run --persona me\n');
    expect(status).toBe(1);
  });

  it("`explore` names a persona that does not exist before it asks for a key", () => {
    const { status, stderr } = pixelcheck("explore", "--url", "https://shop.example", "--goal", "Look", "--persona", "uk-english-powr-desktop");
    expect(stderr).toContain(`No persona has the id "uk-english-powr-desktop". Did you mean "${BUNDLED}"?`);
    expect(status).toBe(1);
  });
});

describe("a command that does not exist", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("is named, with the nearest one there is", () => {
    const { status, stderr } = pixelcheck("doktor");
    expect(stderr).toBe("error: unknown command 'doktor'. Did you mean 'doctor'?\nRun `pixelcheck --help` for the commands.\n");
    expect(status).toBe(1);
  });

  it("gets no suggestion when nothing is near, and a step command counts as one", () => {
    expect(pixelcheck("frobnicate", "--json").stderr).toBe("error: unknown command 'frobnicate'\nRun `pixelcheck --help` for the commands.\n");
    expect(pixelcheck("clikc").stderr).toContain("Did you mean 'click'?");
  });

  it("is not what a real command, `help` or an option without a command is taken for", () => {
    expect(pixelcheck("help").stdout).toContain("Usage: pixelcheck");
    expect(pixelcheck("--nonsense").stderr).toContain("unknown option '--nonsense'");
    expect(pixelcheck("run", "extra").stderr).toContain("too many arguments for 'run'");
  });
});

describe("`explain` without a report named", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("reads the newest audit, also one an AI made over MCP, and says which", () => {
    const save = (folder: string, day: number): string => {
      const file = path.join("reports", folder, "audit.json");
      fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), JSON.stringify({ run_id: path.basename(folder), results: [] }));
      fs.utimesSync(path.join(dir, file), new Date(Date.UTC(2026, 0, day)), new Date(Date.UTC(2026, 0, day)));
      return file;
    };
    save("2026-01-01_120000_manual", 1);
    const byAi = save("mcp/2026-01-02_120000_caller", 2);
    const { status, stdout } = pixelcheck("explain");
    expect(stdout).toContain(`Report: ${byAi} (the newest; --report <path> reads another)\nRun: 2026-01-02_120000_caller\n`);
    expect(status).toBe(0);
    const explored = save("mcp-explore/2026-01-03_120000_caller", 3);
    expect(JSON.parse(pixelcheck("explain", "localization", "--json").stdout)).toMatchObject({ report: explored, run_id: "2026-01-03_120000_caller" });
  });
});

describe("the wizard with answers through a pipe", { timeout: SPAWN_TIMEOUT_MS }, () => {
  const read = (...file: string[]) => fs.readFileSync(path.join(dir, ...file), "utf8");

  it("takes one line for each question, in order, and the default for an empty one", () => {
    // The last line has no line break, as with `printf`.
    const { status, stdout } = pixelcheckGiven("piped\nMy shop\nhttps://shop.example\nn\nn", "init");
    expect(status, stdout).toBe(0);
    expect(parse(read("piped", "config.yaml"))).toMatchObject({ project_name: "My shop", base_url: "https://shop.example" });
    expect(fs.readdirSync(path.join(dir, "piped", "scenarios"))).toEqual(["00-smoke.yaml"]);
    expect(stdout).toContain("Project name [piped]: My shop\n");

    expect(pixelcheckGiven("piped-too\r\n\r\n\r\ny\r\nn\r\n", "init").status).toBe(0);
    expect(parse(read("piped-too", "config.yaml"))).toMatchObject({ project_name: "piped-too", base_url: "http://localhost:3000" });
    expect(fs.readdirSync(path.join(dir, "piped-too", "scenarios"))).toEqual(["00-smoke.yaml", "homepage-smoke.yaml"]);
  });

  it("writes nothing when they end too early, and says which one is missing", () => {
    for (const [input, missing] of [["", "Project directory"], ["half\nHalf\n", "Base URL"]] as const) {
      const { status, stderr } = pixelcheckGiven(input, "init");
      expect(stderr).toMatch(new RegExp(`^No answer to "${missing}[^"]*", so nothing was written\\. `));
      expect(stderr).toContain("pixelcheck init <dir> --name <name> --url <url>");
      expect(status).toBe(1);
    }
    expect(fs.existsSync(path.join(dir, "half"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "config.yaml"))).toBe(false);
  });
});
