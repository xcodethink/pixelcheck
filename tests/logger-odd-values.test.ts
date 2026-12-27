/** What the log file holds when the thing logged is not a plain object. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { _closeLoggerStreamsForTests, _resetLoggerForTests, getLogger, type Logger } from "../src/core/logger.js";

const SIGNED = "https://shop.example/reset?token=blue-horse-battery-staple";
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "logger-odd-"));
  vi.stubEnv("LOG_FILE", path.join(dir, "log.ndjson"));
  vi.stubEnv("LOG_PRETTY", "0");
  vi.stubEnv("LOG_LEVEL", "info");
  _resetLoggerForTests();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await _closeLoggerStreamsForTests();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function logged(write: (log: Logger) => void): Promise<string> {
  write(getLogger("odd"));
  await _closeLoggerStreamsForTests();
  return fs.readFileSync(path.join(dir, "log.ndjson"), "utf8");
}

it("an error logged on its own keeps its message and loses the credential in it", async () => {
  const text = await logged((log) => log.error(new Error(`could not open ${SIGNED}`)));
  expect(text).toContain("could not open https://shop.example/reset?token=");
  expect(text).not.toContain("blue-horse-battery-staple");
});

it("a list logged on its own loses the credential in it", async () => {
  const text = await logged((log) => log.info([SIGNED, "second"], "addresses"));
  expect(text).toContain("second");
  expect(text).toContain("addresses");
  expect(text).not.toContain("blue-horse-battery-staple");
});

it("a value that cannot be written as JSON does not stop the line", async () => {
  const broken = { toJSON: () => { throw new Error("no"); } };
  let deep: Record<string, unknown> = { broken, big: 10n };
  for (let i = 0; i < 20; i++) deep = { next: deep };
  const text = await logged((log) => {
    log.info({ deep }, "still here");
    log.info({ deep: { broken } }, "and here");
  });
  expect(text).toContain("still here");
  expect(text).toContain("and here");
});
