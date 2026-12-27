/**
 * The global env file (`~/.pixelcheck/.env`) loads only PixelCheck's own
 * settings.
 *
 * The CLI used to load the whole file into its environment, so every
 * variable in it was there for a scenario's `${env.X}` to read. Now only
 * PixelCheck's own settings load from it: the PIXELCHECK_ and AUDIT_
 * settings and the other variables the source reads by name. Variables only
 * scenarios and personas read through their templates stay out, and a
 * variable already set keeps its value. tests/global-env-cli.test.ts runs
 * the CLI itself.
 *
 * Every file here is a fake written to a temporary directory.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const debug = vi.hoisted(() => vi.fn());

vi.mock("../src/core/logger.js", async () => {
  const actual = await vi.importActual<typeof import("../src/core/logger.js")>("../src/core/logger.js");
  return {
    ...actual,
    getLogger: (name: string) => (name === "global-env" ? { debug } : actual.getLogger(name)),
  };
});

import { isPixelcheckSetting, loadGlobalEnvFile } from "../src/core/global-env.js";
import { buildCapabilities } from "../src/mcp/tools/list-capabilities.js";

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "global-env-file-"));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  debug.mockReset();
});

function writeFile(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

describe("loadGlobalEnvFile", () => {
  const globalFile = () =>
    writeFile(
      path.join(dir, "unit-home", ".pixelcheck", ".env"),
      [
        "ANTHROPIC_API_KEY=sk-ant-fake-for-tests",
        "AUDIT_COST_MAX_RUN_USD=2",
        "PIXELCHECK_MAX_RETRIES=1",
        "LOG_LEVEL=warn",
        "SLACK_WEBHOOK=https://hooks.example/fake",
        "STRIPE_TEST_CARD_NUMBER=4242424242424242",
        "BASE_URL=https://not-a-setting.example/",
        "AWS_SECRET_ACCESS_KEY=fake-aws-value-3c9a",
        "TEST_GOOGLE_US_PASSWORD=fake-password-5e21",
        "PROXY_JP=http://fake-proxy.example:8080",
      ].join("\n"),
    );

  it("loads PixelCheck's own settings and leaves every other variable out", () => {
    const env: NodeJS.ProcessEnv = {};
    const out = loadGlobalEnvFile(globalFile(), env);
    expect(env).toEqual({
      ANTHROPIC_API_KEY: "sk-ant-fake-for-tests",
      AUDIT_COST_MAX_RUN_USD: "2",
      PIXELCHECK_MAX_RETRIES: "1",
      LOG_LEVEL: "warn",
      SLACK_WEBHOOK: "https://hooks.example/fake",
      STRIPE_TEST_CARD_NUMBER: "4242424242424242",
    });
    expect(out.ignored).toEqual(["BASE_URL", "AWS_SECRET_ACCESS_KEY", "TEST_GOOGLE_US_PASSWORD", "PROXY_JP"]);
  });

  it("keeps a value the environment already has, even an empty one", () => {
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "from-the-shell", LOG_LEVEL: "" };
    const out = loadGlobalEnvFile(globalFile(), env);
    expect(env.ANTHROPIC_API_KEY).toBe("from-the-shell");
    expect(env.LOG_LEVEL).toBe("");
    expect(out.loaded).toEqual([
      "AUDIT_COST_MAX_RUN_USD",
      "PIXELCHECK_MAX_RETRIES",
      "SLACK_WEBHOOK",
      "STRIPE_TEST_CARD_NUMBER",
    ]);
  });

  it("loads nothing when there is no file", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(loadGlobalEnvFile(path.join(dir, "nowhere", ".env"), env)).toEqual({ loaded: [], ignored: [] });
    expect(env).toEqual({});
  });

  it("logs how many variables it ignored, and their names, at debug level, never their values", () => {
    loadGlobalEnvFile(globalFile(), {});
    expect(debug).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(debug.mock.calls);
    expect(logged).toContain("AWS_SECRET_ACCESS_KEY");
    expect(debug.mock.calls[0]![0]).toMatchObject({ count: 4 });
    for (const value of [
      "not-a-setting.example",
      "fake-aws-value-3c9a",
      "fake-password-5e21",
      "fake-proxy.example",
      "sk-ant-fake-for-tests",
      "hooks.example",
    ]) {
      expect(logged).not.toContain(value);
    }
  });

  it("accepts every variable list_capabilities documents", () => {
    const names = (buildCapabilities([]) as { env: Array<{ name: string }> }).env.map((e) => e.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => !isPixelcheckSetting(n))).toEqual([]);
  });

  /**
   * Variables the source reads that belong to the system, Node or Playwright
   * rather than to PixelCheck. They are not loaded from the global env file.
   */
  const NOT_PIXELCHECK_SETTINGS: Readonly<Record<string, string>> = {
    HOME: "the system's",
    USERPROFILE: "the system's",
    LOCALAPPDATA: "the system's (Windows)",
    SystemRoot: "the system's (Windows)",
    TMPDIR: "the system's",
    PATH: "the system's: where the program of a password store is",
    DISPLAY: "the system's (Linux): whether there is a screen",
    WAYLAND_DISPLAY: "the system's (Linux): whether there is a screen",
    CI: "set by CI services",
    DEBUG: "the debug package's: Playwright writes down what it does with it",
    NODE_ENV: "Node's convention",
    NODE_EXTRA_CA_CERTS: "Node's own, read as Node starts",
    PLAYWRIGHT_BROWSERS_PATH: "Playwright's own",
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "Playwright's own",
    XDG_CURRENT_DESKTOP: "the desktop's (Linux)",
  };

  it("accepts every variable the source reads by name", () => {
    // A setting read as `process.env.NAME` (or `process.env["NAME"]`) that
    // the global env file does not load would stop working, without a word,
    // for anyone who keeps it there.
    const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    const names = new Set<string>();
    for (const file of files) {
      const code = fs.readFileSync(path.join(src, file), "utf8");
      for (const m of code.matchAll(/process\.env(?:\.([A-Za-z_]\w*)|\[\s*["'`]([A-Za-z_]\w*)["'`]\s*\])/g)) {
        names.add((m[1] ?? m[2])!);
      }
    }
    // The scan itself works: these are read by name today.
    expect([...names]).toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY", "SLACK_WEBHOOK", "PIXELCHECK_HOME"]));
    const refused = [...names].filter((n) => !(n in NOT_PIXELCHECK_SETTINGS) && !isPixelcheckSetting(n)).sort();
    expect(refused).toEqual([]);
  });
});
