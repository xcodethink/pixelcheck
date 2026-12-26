/**
 * Steps that act on the page are not re-run by the outer retry, and a
 * computer-use task that fails part-way still counts what it spent.
 *
 * A computer_use task, a custom handler, or an assert_visual with
 * critical_review (which escalates to a computer_use pass) may have
 * clicked, typed or submitted before it failed. The step's `retry`, 2 by
 * default, ran it again from the start, repeating those actions and
 * paying for the model calls again. And the cost of a computer-use task
 * that threw was never added to the unit's, so `budget_usd` saw less than
 * was spent.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Persona, Scenario, Step } from "../src/core/types.js";

const runCritic = vi.hoisted(() => vi.fn());
const runComputerUseTask = vi.hoisted(() => vi.fn());

vi.mock("../src/core/critic.js", () => ({ runCritic, CriticReplyError: class extends Error {} }));
vi.mock("../src/core/computer-use.js", () => ({ runComputerUseTask }));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: vi.fn(async () => undefined) }));

import { executeStep, type StepContext } from "../src/handlers/index.js";

function makeCtx(): StepContext {
  return {
    page: {
      url: () => "https://shop.example/",
      waitForTimeout: vi.fn(async () => undefined),
      evaluate: vi.fn(async () => ""),
    },
    recorder: {
      screenshot: vi.fn(async () => ({ filepath: "x.png", sha256: "0" })),
      screenshotSegments: vi.fn(async () => ({
        full: { filepath: "x.png", sha256: "0" },
        thumbnail: Buffer.from([1]),
        segments: [],
      })),
      drainConsoleErrors: vi.fn(() => []),
    },
    persona: { id: "p", display_name: "P" } as unknown as Persona,
    scenario: { id: "s", name: "s", mode: "scripted", start_url: "https://shop.example/" } as unknown as Scenario,
    models: { default: "m", critic: "m", computerUse: "m" },
    store: {},
    criticResults: [],
    cost: { value: 0 },
    stripeSecrets: {},
    diffResults: [],
  } as unknown as StepContext;
}

const step = (type: Step["type"], fields: Record<string, unknown>): Step =>
  ({ id: "s1", type, critical: false, critical_review: false, retry: 2, ...fields }) as Step;

/** A computer-use task that pays for one model call, then fails. */
function failAfterPaying(usd: number): void {
  runComputerUseTask.mockImplementation(async (opts: { spent?: { value: number } }) => {
    if (opts.spent) opts.spent.value += usd;
    throw new Error("the model call timed out");
  });
}

let dir: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "step-no-rerun-"));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  runCritic.mockReset();
  runComputerUseTask.mockReset();
});

describe("steps that act on the page run once", () => {
  it("computer_use: runs once and counts the cost spent before it failed", async () => {
    failAfterPaying(0.25);
    const ctx = makeCtx();
    const result = await executeStep(step("computer_use", { task: "Check out", max_iterations: 5 }), ctx);
    expect(result.status).not.toBe("pass");
    expect(runComputerUseTask).toHaveBeenCalledTimes(1);
    expect(ctx.cost.value).toBeCloseTo(0.25);
  });

  it("assert_visual with critical_review: the escalation runs once and its cost is counted", async () => {
    runCritic.mockResolvedValue({ scores: [{ dimension: "layout", score: 3 }], issues: [], costUsd: 0.1 });
    failAfterPaying(0.5);
    const ctx = makeCtx();
    const result = await executeStep(
      step("assert_visual", { instruction: "Looks right", critical_review: true }),
      ctx,
    );
    expect(result.status).not.toBe("pass");
    expect(runCritic).toHaveBeenCalledTimes(1);
    expect(runComputerUseTask).toHaveBeenCalledTimes(1);
    expect(ctx.cost.value).toBeCloseTo(0.6);
  });

  it("custom: the handler runs once", async () => {
    const handler = path.join(dir, "handler.mjs");
    fs.writeFileSync(
      handler,
      "export default async () => { globalThis.__customRuns = (globalThis.__customRuns ?? 0) + 1; throw new Error('submit failed'); };\n",
    );
    const g = globalThis as { __customRuns?: number };
    g.__customRuns = 0;
    const result = await executeStep(step("custom", { handler: pathToFileURL(handler).href }), {
      ...makeCtx(),
      allowCustomHandlers: true,
    });
    expect(result.status).not.toBe("pass");
    expect(g.__customRuns).toBe(1);
  });

  it("a successful computer_use task still adds its cost once", async () => {
    runComputerUseTask.mockResolvedValue({
      finalText: "done",
      iterations: 1,
      costUsd: 0.3,
      history: [],
      reachedLimit: false,
    });
    const ctx = makeCtx();
    const result = await executeStep(step("computer_use", { task: "Check out", max_iterations: 5 }), ctx);
    expect(result.status).toBe("pass");
    expect(ctx.cost.value).toBeCloseTo(0.3);
  });
});

describe("other steps keep their retry", () => {
  it("assert_visual without critical_review is retried", async () => {
    runCritic.mockRejectedValue(new Error("the model call timed out"));
    const result = await executeStep(step("assert_visual", { instruction: "Looks right", retry: 1 }), makeCtx());
    expect(result.status).not.toBe("pass");
    expect(runCritic).toHaveBeenCalledTimes(2);
  }, 15_000);
});
