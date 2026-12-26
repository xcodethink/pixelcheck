/**
 * `pixelcheck record` around the recorder: what it checks before a window
 * opens, what it says, and what is left when it ends. The recorder itself
 * runs in tests/integration/record.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { playwrightRecorder, recordCommand, type RecordCommandOptions, type Recorder, type RecorderEnd } from "../../src/commands/record.js";

const PASSWORD = "correct-horse-example";
const RECORDING = `import { test, expect } from '@playwright/test';

test('test', async ({ page }) => {
  await page.goto('http://127.0.0.1:3000/login');
  await page.getByRole('textbox', { name: 'Email' }).fill('alice@example.com');
  await page.getByRole('textbox', { name: 'Password' }).fill('${PASSWORD}');
  await page.getByRole('button', { name: 'Sign in' }).click();
});`;
const URL_A = "http://127.0.0.1:3000/login?token=example-reset-link-0001";
const FILE = "tests/e2e/login.spec.ts";

let project: string;
let said: string[];
let errors: string[];

beforeEach(() => {
  project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-record-test-")));
  vi.spyOn(process, "cwd").mockReturnValue(project);
  said = [];
  errors = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(project, { recursive: true, force: true });
});

/** A recorder that writes `source` and ends. */
function recorder(source: string | null, end: RecorderEnd = { exitCode: 0 }, meanwhile?: (output: string) => void): Recorder & { outputs: string[] } {
  const outputs: string[] = [];
  return {
    outputs,
    missing: null,
    record: async (_address, output) => {
      outputs.push(output);
      if (source !== null) fs.writeFileSync(output, source);
      meanwhile?.(output);
      return end;
    },
  };
}

const run = (r: Recorder, opts: Partial<RecordCommandOptions> = {}, address = URL_A): Promise<number> =>
  recordCommand(address, { output: FILE, ...opts }, { out: (l) => said.push(l), err: (l) => errors.push(l) }, r);

const written = (): string | null => {
  const file = path.join(project, FILE);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
};

describe("pixelcheck record", () => {
  it("saves the recording without what was typed, and says what to set", async () => {
    const r = recorder(RECORDING, { exitCode: 0 }, (output) => {
      if (process.platform !== "win32") expect(fs.statSync(path.dirname(output)).mode & 0o077).toBe(0);
    });
    expect(await run(r)).toBe(0);
    expect(written()).toContain('test("login", async');
    expect(written()).toContain("process.env.TEST_PASSWORD");
    const all = [...said, ...errors, written()].join("\n");
    expect(all).not.toMatch(/correct-horse|alice|reset-link/);
    expect(said.join("\n")).toMatch(/network guard does not check/);
    expect(said.join("\n")).toMatch(/Saved tests\/e2e\/login\.spec\.ts: 3 steps\.\n.*\n- TEST_EMAIL: .*\n- TEST_PASSWORD: what you typed into "Password"\n/);
    expect(said.at(-1)).toBe("Run it with: pixelcheck test tests/e2e/login.spec.ts");
    // The recorder's own file, with everything typed, is gone.
    expect(fs.existsSync(path.dirname(r.outputs[0]!))).toBe(false);
  });

  it("keeps ordinary values with --keep-values", async () => {
    expect(await run(recorder(RECORDING), { keepValues: true })).toBe(0);
    expect(written()).toContain('fill("alice@example.com")');
    expect(written()).not.toContain(PASSWORD);
    expect(said.join("\n")).toMatch(/ordinary fields/);
  });

  it.each<[string, Partial<RecordCommandOptions>, string, RegExp]>([
    ["an address without its beginning", {}, "localhost:3000/login", /Give it in full/],
    ["an address of another kind", {}, "file:///etc/hosts", /Give it in full/],
    ["a file outside the project", { output: "../login.spec.ts" }, URL_A, /not in /],
    ["a file that is no test", { output: "login.ts" }, URL_A, /\.spec\.ts or \.test\.ts/],
  ])("opens nothing for %s", async (_what, opts, address, why) => {
    const r = recorder(RECORDING);
    expect(await run(r, opts, address)).toBe(2);
    expect(r.outputs).toEqual([]);
    expect(errors.join("\n")).toMatch(why);
  });

  it("replaces a file only with --overwrite, and says so before recording", async () => {
    fs.mkdirSync(path.join(project, "tests/e2e"), { recursive: true });
    fs.writeFileSync(path.join(project, FILE), "// mine\n");
    const r = recorder(RECORDING);
    expect(await run(r)).toBe(2);
    expect(r.outputs).toEqual([]);
    expect(errors.join()).toMatch(/pass --overwrite to replace it/);
    expect(written()).toBe("// mine\n");
    expect(await run(r, { overwrite: true })).toBe(0);
    expect(written()).toContain("TEST_PASSWORD");
  });

  it("says how to install the browser with a window when it is not there", async () => {
    vi.spyOn(chromium, "executablePath").mockReturnValue(path.join(project, "chrome"));
    expect(await run(playwrightRecorder())).toBe(2);
    expect(errors.join()).toMatch(/pixelcheck install --headed/);
    expect(written()).toBeNull();
  });

  it.each([
    ["an empty recording", RECORDING.split("\n").filter((l) => !/fill|click/.test(l)).join("\n"), 0],
    ["no recording", null, 1],
  ])("saves nothing for %s", async (_what, source, exitCode) => {
    expect(await run(recorder(source, { exitCode, error: `page.goto: net::ERR_CONNECTION_REFUSED at ${URL_A}` }))).toBe(2);
    expect(written()).toBeNull();
    expect(errors.join()).toMatch(/Nothing was recorded/);
    expect(errors.join().includes("ERR_CONNECTION_REFUSED")).toBe(exitCode === 1);
    expect(errors.join()).not.toContain("reset-link");
  });

  it("saves what there is when the recorder ends with an error, and says so", async () => {
    expect(await run(recorder(RECORDING, { exitCode: 1 }))).toBe(0);
    expect(written()).toContain("TEST_PASSWORD");
    expect(said.join("\n")).toMatch(/last steps may be missing/);
  });

  it("saves nothing when half of it is there, and does not show it", async () => {
    expect(await run(recorder(RECORDING.slice(0, -30)))).toBe(1);
    expect(written()).toBeNull();
    expect(errors.join()).toMatch(/not saved/);
    expect(errors.join()).not.toContain(PASSWORD);
  });

  it("saves nothing when it is stopped", async () => {
    const r = recorder(RECORDING, { exitCode: 130 }, () => process.emit("SIGINT"));
    expect(await run(r)).toBe(130);
    expect(written()).toBeNull();
    expect(errors).toEqual(["Stopped. Nothing was saved."]);
    expect(fs.existsSync(path.dirname(r.outputs[0]!))).toBe(false);
  });
});
