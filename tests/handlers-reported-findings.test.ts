/** What a step of an audit reports about the page and about its own cost, in the words and numbers a reader gets. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StepSchema } from "../src/core/types.js";

const { critic, waitForMessage } = vi.hoisted(() => ({ critic: vi.fn(), waitForMessage: vi.fn() }));
vi.mock("../src/core/critic.js", async (original) => ({ ...(await original<object>()), runCritic: critic }));
vi.mock("../src/core/email.js", async (original) => ({ ...(await original<object>()), waitForMessage }));
vi.mock("../src/core/page-stability.js", () => ({ waitForPageStable: async () => undefined }));

import { CriticReplyError } from "../src/core/critic.js";
import { getLogger } from "../src/core/logger.js";
import { executeStep, type StepContext } from "../src/handlers/index.js";

const page = (over: Record<string, unknown> = {}) => ({ url: () => "https://shop.example/", evaluate: async () => false, addScriptTag: async () => {}, on: () => {}, off: () => {}, ...over });
const context = (over: Record<string, unknown> = {}) => ({
  page: page(), stagehand: {}, persona: { id: "buyer" }, scenario: { id: "s", steps: [] },
  recorder: {
    screenshot: async () => ({ filepath: "/nowhere/s.png", sha256: "0" }), drainConsoleErrors: () => [],
    screenshotSegments: async () => ({ full: { filepath: "/nowhere/s.png", sha256: "0" }, thumbnail: Buffer.alloc(1), segments: [] }),
  },
  models: { default: "m", critic: "m", computerUse: "m" }, store: {}, criticResults: [], cost: { value: 0 }, stripeSecrets: {}, diffResults: [], ...over,
}) as unknown as StepContext;
const step = (given: Record<string, unknown>) => StepSchema.parse({ id: "check", retry: 0, ...given });

beforeEach(() => {
  critic.mockReset();
  waitForMessage.mockReset();
});

describe("a visual check whose reply cannot be read", () => {
  it("fails, and what the reply cost still counts toward the budget", async () => {
    critic.mockRejectedValue(new CriticReplyError("The reply was not JSON.", 0.04));
    const ctx = context();
    const result = await executeStep(step({ type: "assert_visual", instruction: "Is it clear?" }), ctx);
    expect(result.error).toContain("not JSON");
    expect(result.status).not.toBe("pass");
    expect(ctx.cost.value).toBeCloseTo(0.04, 10);
    expect(ctx.criticResults).toEqual([]);
  });

  it("costs nothing when no reply came", async () => {
    critic.mockRejectedValue(new Error("no network"));
    const ctx = context();
    await executeStep(step({ type: "assert_visual", instruction: "Is it clear?" }), ctx);
    expect(ctx.cost.value).toBe(0);
  });
});

describe("a visual check whose reply judges nothing", () => {
  const reply = (verdict: Record<string, unknown>) => ({ verdict, scores: [], issues: [], costUsd: 0.01, raw: {} });
  it.each([[{}], [{ passed: false }]])("does not pass, and what it cost still counts: %j", async (verdict) => {
    critic.mockResolvedValue(reply(verdict));
    const ctx = context();
    const result = await executeStep(step({ type: "assert_visual", instruction: "Is it clear?" }), ctx);
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("no score and no issue");
    expect(ctx.cost.value).toBeCloseTo(0.01, 10);
    expect(ctx.criticResults).toEqual([]);
  });

  it("passes when the reply says that it passed", async () => {
    critic.mockResolvedValue(reply({ passed: true }));
    expect((await executeStep(step({ type: "assert_visual", instruction: "Is it clear?" }), context())).status).toBe("pass");
  });
});

describe("a visual check the model says the page does not pass", () => {
  const statusFor = async (passed: boolean | undefined, score: number, severity?: string) => {
    const issues = severity ? [{ severity, description: "d", recommendation: "r" }] : [];
    critic.mockResolvedValue({ verdict: { passed }, scores: [{ dimension: "completion", score }], issues, costUsd: 0, raw: {} });
    return (await executeStep(step({ type: "assert_visual", instruction: "Is it clear?" }), context())).status;
  };

  it("is a warning at least, however good the scores are", async () => {
    expect(await statusFor(false, 9)).toBe("warn");
    expect(await statusFor(false, 9, "low")).toBe("warn");
  });

  it("still fails where it failed before", async () => {
    expect(await statusFor(false, 3)).toBe("fail");
    expect(await statusFor(false, 9, "critical")).toBe("fail");
  });

  it("changes nothing when it passes, or when the model does not say", async () => {
    expect(await statusFor(true, 9)).toBe("pass");
    expect(await statusFor(undefined, 9)).toBe("pass");
    expect(await statusFor(true, 6)).toBe("warn");
  });
});

describe("the dimensions of a visual check", () => {
  const scenario = { id: "s", steps: [], scoring_dimensions: ["completion", "localization"] };
  const asked = async (given: Record<string, unknown>, origin?: "model") => {
    critic.mockResolvedValue({ verdict: {}, scores: [{ dimension: "trust_signals", score: 9 }], issues: [], costUsd: 0, raw: {} });
    await executeStep(step({ type: "assert_visual", instruction: "Is it clear?", ...given }), context({ scenario }), origin);
    return (critic.mock.lastCall![0] as { dimensions: string[] }).dimensions;
  };

  it("are those the step lists, and else those of its scenario", async () => {
    expect(await asked({ dimensions: ["trust_signals", "payment_flow_clarity"] })).toEqual(["trust_signals", "payment_flow_clarity"]);
    expect(await asked({})).toEqual(["completion", "localization"]);
    expect(await asked({ dimensions: [] })).toEqual(["completion", "localization"]);
  });

  it("of a step an agent wrote are always those of its scenario", async () => {
    expect(await asked({ dimensions: ["visual_polish"] }, "model")).toEqual(["completion", "localization"]);
  });
});

describe("an element check", () => {
  const rows = (count: number, text: string | null = "Total: 3") => {
    const locator = { first: () => locator, isVisible: async () => count > 0, textContent: async () => text, count: async () => count };
    return page({ locator: () => locator });
  };
  const check = (count: number, expected?: Record<string, unknown>, text: string | null = null) =>
    executeStep(step({ type: "assert_dom", selector: ".price", ...(expected ? { expected } : {}) }), context({ page: rows(count, text) }));

  it("with only a selector asks whether the element is on the page", async () => {
    expect((await check(2)).status).toBe("pass");
    const missing = await check(0);
    expect(missing.status).not.toBe("pass");
    expect(missing.error).toBe('assert_dom failed: nothing on the page matches ".price"');
  });

  it("is named in the log of its attempts", async () => {
    const error = vi.spyOn(getLogger("retry"), "error");
    await check(0);
    expect(error.mock.calls.map(([fields]) => (fields as unknown as { label: string }).label)).toEqual(['assert_dom step "check"']);
    error.mockRestore();
  });

  it("without the element meets only an expectation that it is absent", async () => {
    for (const expected of [{}, { visible: true }, { text_contains: "" }]) {
      expect((await check(0, expected)).error).toContain('nothing on the page matches ".price"');
    }
    for (const expected of [{ visible: false }, { count: 0 }]) expect((await check(0, expected)).status).toBe("pass");
    expect((await check(0, { count: 2 })).error).toContain("expected count 2, got 0");
  });

  it("does not take a selector the browser cannot read for an element that is not visible", async () => {
    const unreadable = async () => {
      throw new Error("Unexpected token in selector");
    };
    const locator = { first: () => locator, isVisible: unreadable, textContent: unreadable, count: unreadable };
    const result = await executeStep(step({ type: "assert_dom", selector: "h1[", expected: { visible: false } }), context({ page: page({ locator: () => locator }) }));
    expect(result.status).not.toBe("pass");
    expect(result.error).toContain("Unexpected token");
  });

  it("names every expectation that was not met, with what was there", async () => {
    const check = step({ type: "assert_dom", selector: "tr", expected: { visible: false, text_contains: "Total: 4", count: 4 } });
    const { status, error } = await executeStep(check, context({ page: rows(3) }));
    expect(status).not.toBe("pass");
    expect(error).toContain('expected visible=false, got true; expected text to contain "Total: 4", got "Total: 3"; expected count 4, got 3');
  });

  it("with a `timeout` waits that long, once, for all that is expected", async () => {
    let now = 0;
    const appearing = (at: number) => {
      const there = () => now >= at;
      const locator = { first: () => locator, isVisible: async () => there(), textContent: async () => (there() ? "Total: 3" : null), count: async () => (there() ? 1 : 0) };
      return page({ locator: () => locator, waitForTimeout: async (ms: number) => { now += ms; } });
    };
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const run = async (at: number, over: Record<string, unknown> = {}) => {
      now = 0;
      return executeStep(step({ type: "assert_dom", selector: ".total", expected: { visible: true, text_contains: "3" }, timeout: 5_000, retry: 2, ...over }), context({ page: appearing(at) }));
    };
    try {
      expect(await run(4_000)).toMatchObject({ status: "pass", retries_used: 0 });
      expect(await run(9_000)).toMatchObject({ error: 'assert_dom failed: nothing on the page matches ".total" (waited 5000 ms)', retries_used: 0 });
      expect(now).toBe(5_000);
      expect((await run(4_000, { timeout: undefined, retry: 0 })).status).not.toBe("pass");
    } finally {
      clock.mockRestore();
    }
  });

  it("with a `timeout` goes on when the page is replaced meanwhile, and ends at once for a selector that cannot be read", async () => {
    const failing = (message: string) => {
      let calls = 0;
      const locator = { first: () => locator, count: async () => { if (calls++ === 0) throw new Error(message); return 1; } };
      return page({ locator: () => locator, waitForTimeout: async () => undefined });
    };
    const run = (message: string) => executeStep(step({ type: "assert_dom", selector: "h1", timeout: 5_000 }), context({ page: failing(message) }));
    expect((await run("locator.count: Execution context was destroyed, most likely because of a navigation")).status).toBe("pass");
    expect((await run('Unexpected token "" while parsing css selector')).error).toContain("Unexpected token");
  });

  it("an element without text does not contain the words asked for", async () => {
    const { error } = await executeStep(step({ type: "assert_dom", selector: "tr", expected: { text_contains: "Total" } }), context({ page: rows(1, null) }));
    expect(error).toContain('expected text to contain "Total", got ""');
  });
});

describe("an accessibility check", () => {
  const violation = (impact: string | null, tags: string[], targets: string[]) => ({
    id: `rule-${impact}`, impact, tags, description: "Something is wrong", help: "Put it right", helpUrl: "https://rules.example/", nodes: targets.map((t) => ({ target: [t] })),
  });
  const run = async (violations: unknown[]) => {
    const evaluate = vi.fn().mockResolvedValueOnce(false).mockResolvedValue({ violations, passes: [], incomplete: [] });
    const ctx = context({ page: page({ evaluate }) });
    const result = await executeStep(step({ type: "assert_a11y", standard: "wcag2aa" }), ctx);
    return { result, issues: ctx.criticResults.flatMap((r) => r.issues) };
  };

  it("gives each finding its severity, how often it occurs and where", async () => {
    const { issues } = await run([
      violation("serious", ["wcag2aa", "wcag143"], ["#a", "#b", "#c", "#d"]),
      violation("moderate", ["best-practice"], ["main"]),
      violation("minor", ["cat.text"], ["em"]),
    ]);
    expect(issues.map((i) => i.severity)).toEqual(["high", "medium", "low"]);
    expect(issues[0]!.description).toBe("[rule-serious] Something is wrong (4 instances: #a; #b; #c)");
    expect(issues[1]!.description).toContain("(1 instance: main)");
    expect(issues.map((i) => i.recommendation)).toEqual([
      "Put it right. WCAG: wcag2aa, wcag143. Reference: https://rules.example/",
      "Put it right. WCAG: best-practice. Reference: https://rules.example/",
      "Put it right. Reference: https://rules.example/",
    ]);
    expect(issues[0]).toMatchObject({ wcag_level: "AA", wcag_criterion: "1.4.3" });
  });
});

describe("a check for an e-mail", () => {
  it("takes only the message that has both the subject and the words, in its text or its HTML", async () => {
    let wanted!: (m: Record<string, unknown>) => boolean;
    waitForMessage.mockImplementation(async (_inbox: unknown, matches: typeof wanted) => {
      wanted = matches;
      return { from: "shop@shop.example", subject: "Your code", receivedAt: "2026-01-01T00:00:00Z" };
    });
    const ctx = context({ tempInbox: { address: "a@b.example" }, store: { order: "A-17" } });
    await executeStep(step({ type: "check_email", expected_subject_contains: "your CODE", expected_body_contains: "order", wait_seconds: 1 }), ctx);
    expect(wanted({ subject: "Your code", text: "For ORDER A-17" })).toBe(true);
    expect(wanted({ subject: "Your code", html: ["<p>Your order</p>"] })).toBe(true);
    expect(wanted({ subject: "Your code", text: "Welcome" })).toBe(false);
    expect(wanted({ subject: "Your code" })).toBe(false);
    expect(wanted({ subject: "News", text: "order" })).toBe(false);
  });
});

describe("a step with code of its own", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-step-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it.each([
    ["exports no function", "export const run = () => {};", "has no default export"],
    ["throws something that is no error", 'export default async () => { throw "out of stock"; };', "failed: out of stock"],
    ["returns nothing", "export default async () => {};", "returned nothing"],
    ["returns a status there is not", 'export default async () => ({ status: "failed" });', 'returned the status "failed"'],
  ])("says which file it was when the file %s", async (_name, code, message) => {
    const file = path.join(dir, "own.mjs");
    fs.writeFileSync(file, code);
    const handler = pathToFileURL(file).href;
    const result = await executeStep(step({ type: "custom", handler, critical: true }), context({ allowCustomHandlers: true }));
    expect(result).toMatchObject({ status: "fail", error: expect.stringContaining(handler) });
    expect(result.error).toContain(message);
  });

  it("reports the reason it gives for a step that did not pass", async () => {
    const file = path.join(dir, "own.mjs");
    fs.writeFileSync(file, 'export default async () => ({ status: "warn", error: "2 items are out of stock" });');
    const result = await executeStep(step({ type: "custom", handler: pathToFileURL(file).href }), context({ allowCustomHandlers: true }));
    expect(result).toMatchObject({ status: "warn", error: "2 items are out of stock" });
  });
});
