/**
 * A process that is killed while it writes the record of a job leaves a
 * whole one: the one before, or the new one. Real processes, killed 50 times
 * (`npm run build` first).
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { newJobId, readJob } from "../../src/core/jobs/store.js";

const STORE = path.resolve("dist/core/jobs/store.js");
const IDENTITY = path.resolve("dist/core/process-identity.js");
const KILLS = 50;
/** So that the write takes milliseconds: a kill then comes in the middle of one. */
const CHARS = 8_000_000;

/** Writes the record of job `id` again and again. */
const WRITER = `
const { newJobRecord, saveJob } = require(${JSON.stringify(STORE)});
const { ownIdentity } = require(${JSON.stringify(IDENTITY)});
const record = { ...newJobRecord("run_tests", ownIdentity()), id: process.argv[1], state: "running" };
const save = (n) => saveJob({ ...record, done: n, partial: { n, text: String(n % 10).repeat(${CHARS}) } });
save(1);
process.stdout.write("written\\n");
for (let n = 2; ; n++) save(n);
`;

let home: string;
beforeAll(() => {
  if (!fs.existsSync(STORE)) throw new Error(`Missing ${STORE}. Run \`npm run build\` before this test.`);
  home = fs.mkdtempSync(path.join(os.tmpdir(), "jobs-killed-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
});
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

const folder = (id: string): string => path.join(home, "jobs", id);

/** The record on file: throws when it is not whole. */
function wholeRecord(id: string): { done: number; state: string } {
  const record = JSON.parse(fs.readFileSync(path.join(folder(id), "state.json"), "utf8")) as { done: number; state: string; partial: { n: number; text: string } };
  expect(record.partial.n).toBe(record.done);
  expect(record.partial.text.length).toBe(CHARS);
  expect(record.partial.text).toBe(String(record.done % 10).repeat(CHARS));
  return record;
}

function startWriter(id: string) {
  const writer = spawn(process.execPath, ["-e", WRITER, id], { env: { ...process.env, PIXELCHECK_HOME: home }, stdio: ["ignore", "pipe", "inherit"] });
  return { writer, written: once(writer.stdout, "data") };
}

describe("the record of a job", () => {
  it(`is whole after each of ${KILLS} kills in the middle of a write, and the job is interrupted`, async () => {
    let killedInAWrite = 0;
    for (let i = 0; i < KILLS; i++) {
      const id = newJobId();
      const { writer, written } = startWriter(id);
      await written;
      const draft = path.join(folder(id), `state.json.${writer.pid}.tmp`);
      while (!fs.existsSync(draft)) await new Promise((resolve) => setImmediate(resolve));
      const ended = once(writer, "exit");
      writer.kill("SIGKILL");
      await ended;

      const { done, state } = wholeRecord(id);
      expect(state).toBe("running");
      if (fs.existsSync(draft)) killedInAWrite++;

      const { record } = await readJob(id);
      expect(record).toMatchObject({ state: "interrupted", done, partial: { n: done } });
      expect(wholeRecord(id)).toMatchObject({ state: "interrupted", done });
    }
    // A draft is left behind when the kill came during the write; without that this would show nothing.
    expect(killedInAWrite).toBeGreaterThan(KILLS / 2);
  }, 120_000);

  it("is whole at every look while it is being written", async () => {
    const id = newJobId();
    const { writer, written } = startWriter(id);
    try {
      await written;
      const seen = new Set<number>();
      for (let i = 0; i < 200; i++) seen.add(wholeRecord(id).done);
      expect(seen.size).toBeGreaterThan(5);
    } finally {
      const ended = once(writer, "exit");
      writer.kill("SIGKILL");
      await ended;
    }
  }, 60_000);
});
