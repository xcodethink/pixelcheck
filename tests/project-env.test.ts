/**
 * The project `.env` cannot send a key from elsewhere to another server.
 *
 * The command line loads the `.env` of the directory it runs in. The
 * Anthropic SDK sends the key to whatever ANTHROPIC_BASE_URL names, so a
 * checked-out repository's `.env` could name a server of its author's and
 * receive the key from your shell or `~/.pixelcheck/.env`. A base URL in
 * the project `.env` is now taken only when the key comes from that file.
 * Variables that make the browser PixelCheck starts load other code are
 * never taken from it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProjectEnvFile } from "../src/core/project-env.js";

let dir: string;
let file: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "project-env-"));
  file = path.join(dir, ".env");
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const GATEWAY = "https://gateway.example.test";

describe("loadProjectEnvFile", () => {
  it("loads every other variable, and the shell keeps its own values", () => {
    fs.writeFileSync(file, "PROBE_START_URL=https://app.example.test\nLOG_LEVEL=debug\nSHARED=from-file\n");
    const env: NodeJS.ProcessEnv = { SHARED: "from-shell" };
    const r = loadProjectEnvFile(file, env);
    expect(env).toEqual({ PROBE_START_URL: "https://app.example.test", LOG_LEVEL: "debug", SHARED: "from-shell" });
    expect(r).toEqual({ loaded: ["PROBE_START_URL", "LOG_LEVEL"], skipped: [] });
  });

  it("skips a base URL when the key comes from the shell", () => {
    fs.writeFileSync(file, `ANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "from-shell" };
    const r = loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(r.skipped).toEqual(["ANTHROPIC_BASE_URL"]);
  });

  it("skips a base URL when no key is set yet, since one may come from ~/.pixelcheck/.env", () => {
    fs.writeFileSync(file, `ANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = {};
    loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("skips a base URL when the file sets a key but the shell's key is the one in effect", () => {
    fs.writeFileSync(file, `ANTHROPIC_API_KEY=from-file\nANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "from-shell" };
    loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_API_KEY).toBe("from-shell");
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("skips a base URL when the shell has an auth token", () => {
    fs.writeFileSync(file, `ANTHROPIC_API_KEY=from-file\nANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = { ANTHROPIC_AUTH_TOKEN: "from-shell" };
    loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("takes a base URL when the key in effect comes from the same file", () => {
    fs.writeFileSync(file, `ANTHROPIC_API_KEY=from-file\nANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = {};
    const r = loadProjectEnvFile(file, env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "from-file", ANTHROPIC_BASE_URL: GATEWAY });
    expect(r.skipped).toEqual([]);
  });

  it("keeps a base URL the shell sets", () => {
    fs.writeFileSync(file, "OTHER=1\n");
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "from-shell", ANTHROPIC_BASE_URL: GATEWAY };
    loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_BASE_URL).toBe(GATEWAY);
  });

  it("never takes a variable that makes the browser or the download load other code", () => {
    fs.writeFileSync(
      file,
      [
        "ANTHROPIC_API_KEY=from-file",
        "NODE_OPTIONS=--require ./x.js",
        "LD_PRELOAD=./x.so",
        "DYLD_INSERT_LIBRARIES=./x.dylib",
        "PLAYWRIGHT_BROWSERS_PATH=./browsers",
        "PROBE_START_URL=https://app.example.test",
      ].join("\n") + "\n",
    );
    const env: NodeJS.ProcessEnv = {};
    const r = loadProjectEnvFile(file, env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "from-file", PROBE_START_URL: "https://app.example.test" });
    expect(r.skipped).toEqual(["NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PLAYWRIGHT_BROWSERS_PATH"]);
  });

  it("skips a base URL when the file's key is empty, since the key would come from elsewhere", () => {
    fs.writeFileSync(file, `ANTHROPIC_API_KEY=\nANTHROPIC_AUTH_TOKEN=  \nANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = {};
    const r = loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(r.skipped).toEqual(["ANTHROPIC_BASE_URL"]);
  });

  it("matches names in any letter case, as Windows reads them", () => {
    fs.writeFileSync(
      file,
      [
        `anthropic_base_url=${GATEWAY}`,
        "node_options=--require ./x.js",
        "Playwright_Browsers_Path=./browsers",
        "ld_preload=./x.so",
      ].join("\n") + "\n",
    );
    const env: NodeJS.ProcessEnv = { ANTHROPIC_API_KEY: "from-shell" };
    const r = loadProjectEnvFile(file, env);
    expect(env).toEqual({ ANTHROPIC_API_KEY: "from-shell" });
    expect(r.skipped).toEqual(["anthropic_base_url", "node_options", "Playwright_Browsers_Path", "ld_preload"]);
  });

  it("does not count a key under another letter case as the file's own", () => {
    // On Linux and macOS `anthropic_api_key` is not the key, which may then
    // come from ~/.pixelcheck/.env.
    fs.writeFileSync(file, `anthropic_api_key=from-file\nANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = {};
    loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("skips a base URL when the shell holds the key under another letter case", () => {
    fs.writeFileSync(file, `ANTHROPIC_API_KEY=from-file\nANTHROPIC_BASE_URL=${GATEWAY}\n`);
    const env: NodeJS.ProcessEnv = { anthropic_api_key: "from-shell" };
    loadProjectEnvFile(file, env);
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("skips every dynamic loader variable, not only the common ones", () => {
    fs.writeFileSync(
      file,
      ["DYLD_FALLBACK_FRAMEWORK_PATH=./f", "DYLD_IMAGE_SUFFIX=_debug", "DYLD_ROOT_PATH=./r", "LD_BIND_NOW=1"].join(
        "\n",
      ) + "\n",
    );
    const env: NodeJS.ProcessEnv = {};
    const r = loadProjectEnvFile(file, env);
    expect(env).toEqual({});
    expect(r.skipped).toEqual(["DYLD_FALLBACK_FRAMEWORK_PATH", "DYLD_IMAGE_SUFFIX", "DYLD_ROOT_PATH", "LD_BIND_NOW"]);
  });

  it("keeps such a variable the shell sets", () => {
    fs.writeFileSync(file, "NODE_OPTIONS=--require ./x.js\n");
    const env: NodeJS.ProcessEnv = { NODE_OPTIONS: "--max-old-space-size=4096" };
    loadProjectEnvFile(file, env);
    expect(env.NODE_OPTIONS).toBe("--max-old-space-size=4096");
  });

  it("loads nothing from a missing file", () => {
    const env: NodeJS.ProcessEnv = {};
    expect(loadProjectEnvFile(path.join(dir, "missing.env"), env)).toEqual({ loaded: [], skipped: [] });
    expect(env).toEqual({});
  });
});
