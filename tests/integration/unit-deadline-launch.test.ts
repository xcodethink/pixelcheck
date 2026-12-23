/**
 * The unit deadline stops a browser that is still starting, also from the
 * command line, where no tool call is running.
 *
 * Real Chromium, frozen with SIGSTOP the moment it appears, so its launch
 * never finishes and the deadline has no wrapper to close. macOS and Linux
 * only: a browser still starting is stopped by killing its process group.
 * No page is opened and no model is called.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadPersonaFile } from "../../src/core/persona.js";
import { runAudit } from "../../src/core/runner.js";
import type { ProjectConfig, Scenario } from "../../src/core/types.js";

const POSIX = process.platform !== "win32";

let tmp: string;
let prevDeadline: string | undefined;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "unit-deadline-launch-"));
  prevDeadline = process.env.PIXELCHECK_UNIT_DEADLINE_MS;
  process.env.PIXELCHECK_UNIT_DEADLINE_MS = "3000";
});

afterEach(() => {
  if (prevDeadline === undefined) delete process.env.PIXELCHECK_UNIT_DEADLINE_MS;
  else process.env.PIXELCHECK_UNIT_DEADLINE_MS = prevDeadline;
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Browsers this process launched: group leaders it is the parent of, with a debugging switch. */
function browserGroups(): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,args="], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  const groups: number[] = [];
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m && m[1] === m[3] && Number(m[2]) === process.pid && /--remote-debugging-p/.test(m[4]!)) {
      groups.push(Number(m[1]));
    }
  }
  return groups;
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(ms: number, done: () => boolean): Promise<void> {
  const start = Date.now();
  while (!done()) {
    if (Date.now() - start > ms) throw new Error(`not done within ${ms} ms`);
    await sleep(25);
  }
}

describe.skipIf(!POSIX)("the unit deadline, with a browser that never finishes starting", () => {
  it("stops the browser and ends the unit with the deadline as its reason", async () => {
    const frozen = new Set<number>();
    let freezing = true;
    const freezer = (async () => {
      while (freezing) {
        for (const g of browserGroups()) {
          if (frozen.has(g)) continue;
          try {
            process.kill(-g, "SIGSTOP");
            frozen.add(g);
          } catch {
            // Gone already.
          }
        }
        await sleep(20);
      }
    })();

    const persona = loadPersonaFile(path.resolve("personas/uk-english-power-desktop.yaml"));
    // The page is never reached: the browser does not finish starting.
    const scenario = {
      id: "never-opens",
      name: "Never opens",
      steps: [{ id: "s1", type: "visit", url: "http://127.0.0.1:9/" }],
    } as Scenario;
    const config = {
      project_name: "unit-deadline-launch",
      base_url: "http://127.0.0.1:9/",
      default_concurrency: 1,
      default_timeout_ms: 30_000,
      default_locale: "en",
      cost_mode: "balanced",
      budget_usd: 0.01,
      redact_patterns: [],
      models: {
        default: "claude-sonnet-4-6",
        critic: "claude-sonnet-4-6",
        computer_use: "claude-opus-4-6",
        planner: "claude-opus-4-6",
        navigator: "claude-sonnet-4-6",
        replan: "claude-sonnet-4-6",
        navigator_economy: "claude-haiku-4-5-20251001",
      },
    } as unknown as ProjectConfig;

    let timer: NodeJS.Timeout | undefined;
    try {
      const started = Date.now();
      const { executionFailures } = await Promise.race([
        runAudit({
          config,
          personas: new Map([[persona.id, persona]]),
          scenarios: [scenario],
          matrix: [{ scenario, personaId: persona.id }],
          outputRoot: tmp,
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("the unit did not stop within 30 s")), 30_000);
        }),
      ]);
      const took = Date.now() - started;

      expect(frozen.size).toBeGreaterThan(0);
      expect(executionFailures).toHaveLength(1);
      expect(executionFailures[0]!.error).toMatch(/wall-clock deadline/);
      // The 3 s deadline, then the kill; not Playwright's own launch timeout.
      expect(took).toBeLessThan(15_000);
      for (const g of frozen) await until(3000, () => !groupAlive(g));
    } finally {
      clearTimeout(timer);
      freezing = false;
      await freezer;
      for (const g of frozen) if (groupAlive(g)) process.kill(-g, "SIGKILL");
    }
  }, 60_000);
});
