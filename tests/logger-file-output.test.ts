/**
 * LOG_FILE, LOG_LEVEL and LOG_PRETTY together: the file gets every line the
 * level lets through, as JSON, also when the terminal shows them in colour.
 * Each case is a process of its own: what is written when it ends is part
 * of what is checked.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const LOGGER = pathToFileURL(path.resolve("src/core/logger.ts")).href;

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "logger-file-"));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Log one debug and one info line in a new process; what the terminal and the file got. */
function log(env: Record<string, string>) {
  const file = path.join(dir, "logs", "run.ndjson");
  const code = `const { getLogger } = await import(${JSON.stringify(LOGGER)});
    const log = getLogger("runner");
    log.debug({ unit: 1 }, "a detail");
    log.info({ password: "blue horse" }, "a step");`;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { ...process.env, LOG_FILE: file, ...env },
    timeout: 30_000,
  });
  const lines = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { msg: string; level: string })
    : [];
  return { screen: child.stderr, stdout: child.stdout, lines, messages: lines.map((l) => l.msg) };
}

describe("LOG_FILE", () => {
  it("gets debug lines when LOG_LEVEL asks for them, and so does the terminal", () => {
    const { screen, messages } = log({ LOG_LEVEL: "debug", LOG_PRETTY: "0" });
    expect(messages).toEqual(["a detail", "a step"]);
    expect(screen).toContain("a detail");
  });

  it("is written as JSON also while the terminal shows the lines in colour", () => {
    const { screen, stdout, lines, messages } = log({ LOG_LEVEL: "debug", LOG_PRETTY: "1" });
    expect(messages).toEqual(["a detail", "a step"]);
    expect(lines[1]).toMatchObject({ level: "info", module: "runner", password: "[REDACTED]" });
    expect(screen).toMatch(/INFO.*a step/);
    expect(screen).not.toContain("blue horse");
    expect(stdout).toBe("");
  });

  it("gets no debug lines at the usual level", () => {
    expect(log({ LOG_LEVEL: "info", LOG_PRETTY: "0" }).messages).toEqual(["a step"]);
  });
});
