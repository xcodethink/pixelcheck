/**
 * Model calls when the network is gone.
 *
 * Real calls through the real client; only `fetch` is replaced, so its
 * retries and its own time limit are part of what is tested. Each failure
 * has to say what happened and what to do, take nothing from the budget that
 * was not spent, and keep the cost of the calls before it.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInCallScope } from "../src/core/call-scope.js";
import { CostGuard, _setCostGuardForTests, withCostRun } from "../src/core/cost-guard.js";
import { describeError } from "../src/core/error-text.js";
import { DEFAULT_MODELS } from "../src/core/models.js";
import { compare } from "../src/core/primitives/compare.js";
import { judge } from "../src/core/primitives/judge.js";
import { callVision } from "../src/core/llm.js";
import { calibrateCriticTool } from "../src/mcp/tools/calibrate-critic.js";

let dir: string;
let guard: CostGuard;
const NO_LIMIT = { maxRunUsd: 1e6, maxRunTokens: 1e12, maxDailyUsd: 1e6, maxDailyTokens: 1e12 };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-no-network-"));
  // The client is made once and keeps the first of these it sees.
  vi.stubEnv("ANTHROPIC_API_KEY", "not-a-key");
  vi.stubEnv("ANTHROPIC_BASE_URL", "");
  vi.stubEnv("PIXELCHECK_LLM_TIMEOUT_MS", "40");
  guard = new CostGuard({ ledgerPath: path.join(dir, "ledger.json"), limits: NO_LIMIT, disabled: false });
  _setCostGuardForTests(guard);
});

afterEach(() => {
  _setCostGuardForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** What Node's `fetch` throws when the connection fails. */
const fetchFailed = (code: string, message: string): Error =>
  Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(message), { code }) });

const DNS = fetchFailed("ENOTFOUND", "getaddrinfo ENOTFOUND api.anthropic.com");
const REFUSED = fetchFailed("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:9");
// A firewall that drops everything: the client reports it as "Request timed out.", without the reason.
const DROPPED = fetchFailed("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error (attempted address: api.anthropic.com:443, timeout: 10000ms)");
const RESET = fetchFailed("ECONNRESET", "read ECONNRESET");

function capture(): { url_input: string; url_final: string; title: string; screenshot_path: string; loaded_at: string } {
  const screenshot_path = path.join(dir, "shot.png");
  fs.writeFileSync(screenshot_path, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64"));
  return { url_input: "https://example.com", url_final: "https://example.com", title: "t", screenshot_path, loaded_at: "2026-12-27T00:00:00.000Z" };
}

const CRITERIA = { rubrics: [], customCriteria: [{ id: "clear", label: "Clear", description: "d" }] };
const VERDICT = JSON.stringify({ verdicts: [{ criterion_id: "clear", score: 7, rationale: "r", evidence: [] }], findings: [], summary: "s" });

/** A reply of the service with 1,000 tokens in and 1,000 out. */
function answered(text: string): Response {
  return new Response(
    JSON.stringify({
      id: "msg",
      type: "message",
      role: "assistant",
      model: DEFAULT_MODELS.critic,
      content: [{ type: "text", text }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1000, output_tokens: 1000 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const nothingHeld = { day: { usd: 0, tokens: 0 }, run: { usd: 0, tokens: 0 } };

describe("a judgement when the service cannot be reached", () => {
  it.each([
    ["the name does not resolve", DNS, "getaddrinfo ENOTFOUND api.anthropic.com"],
    ["nothing accepts the connection", REFUSED, "connect ECONNREFUSED 127.0.0.1:9"],
  ])("%s: says so and what to check, and costs nothing", async (_label, failure, cause) => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(failure)));

    const result = await judge({ capture: capture(), artifactsRoot: path.join(dir, "judges"), ...CRITERIA });

    expect(result).toMatchObject({ status: "error", cost_usd: 0, overall_score: null });
    const [first, detail] = result.error!.split("\n");
    expect(first).toMatch(/Anthropic API could not be reached/);
    expect(first).toMatch(/network, the proxy and ANTHROPIC_BASE_URL/);
    expect(first!.length).toBeLessThanOrEqual(200);
    expect(detail).toBe(`Detail: ${cause}`);
    expect(guard.snapshot().today.usd).toBe(0);
    expect(guard._getHeldForTests()).toEqual(nothingHeld);
  });
});

describe("a judgement whose request was sent and got no answer", () => {
  it("a broken connection: says that the service may have charged for it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(RESET)));

    const result = await judge({ capture: capture(), artifactsRoot: path.join(dir, "judges"), ...CRITERIA });

    expect(result).toMatchObject({ status: "error", cost_usd: 0 });
    const [first, detail] = result.error!.split("\n");
    expect(first).toMatch(/connection to the Anthropic API broke/);
    expect(first).toMatch(/may have charged .* not counted/);
    expect(first!.length).toBeLessThanOrEqual(200);
    expect(detail).toBe("Detail: read ECONNRESET");
    expect(guard._getHeldForTests()).toEqual(nothingHeld);
  });

  it("no answer in time: names the time, the tries and the setting", async () => {
    const fetchThatHangs = vi.fn(
      (_input: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
        }),
    );
    vi.stubGlobal("fetch", fetchThatHangs);

    const result = await judge({ capture: capture(), artifactsRoot: path.join(dir, "judges"), ...CRITERIA });

    expect(fetchThatHangs).toHaveBeenCalledTimes(3);
    const [first] = result.error!.split("\n");
    expect(first).toMatch(/no answer in time, in 3 tries of up to 0\.04 s/);
    expect(first).toMatch(/PIXELCHECK_LLM_TIMEOUT_MS/);
    expect(first).toMatch(/may have charged .* not counted/);
    expect(first!.length).toBeLessThanOrEqual(200);
    expect(result.cost_usd).toBe(0);
    expect(guard._getHeldForTests()).toEqual(nothingHeld);
  });
});

describe("a judgement when a firewall drops the connection", () => {
  it("says to check the network, and does not say that the service was slow", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(DROPPED)));

    const result = await judge({ capture: capture(), artifactsRoot: path.join(dir, "judges"), ...CRITERIA });

    const [first] = result.error!.split("\n");
    expect(first).toMatch(/no answer in time.*Check the network/);
    expect(first!.length).toBeLessThanOrEqual(200);
    expect(guard._getHeldForTests()).toEqual(nothingHeld);
  });
});

describe("a network that goes away in the middle", () => {
  it("keeps the cost of the calls that were answered", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++calls <= 2 ? answered(VERDICT) : Promise.reject(DNS))));

    const result = await withCostRun(() =>
      compare({ a: { capture: capture() }, b: { capture: capture() }, artifactsRoot: path.join(dir, "compares"), ...CRITERIA }),
    );

    expect(calls).toBeGreaterThan(2);
    expect(result.status).toBe("error");
    expect(result.error).toMatch(/could not be reached/);
    expect(result.cost_usd).toBeGreaterThan(0);
    expect(result.cost_usd).toBeCloseTo(guard.snapshot().today.usd, 9);
    // Both sides were judged; what they said is not thrown away.
    expect(result.side_a.judge?.overall_score).toBe(7);
    expect(result.side_b.judge?.overall_score).toBe(7);
  });

  it("a request that gets through on a retry is an ordinary answer", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++calls === 1 ? Promise.reject(RESET) : answered(VERDICT))));

    const result = await judge({ capture: capture(), artifactsRoot: path.join(dir, "judges"), ...CRITERIA });

    expect(result).toMatchObject({ status: "ok", overall_score: 7 });
    expect(result.cost_usd).toBeCloseTo(guard.snapshot().today.usd, 9);
  });
});

describe("a calibration without a network", () => {
  it("says that no sample got a score, and does not pass it off as a bad model", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(DNS)));
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    const { screenshot_path } = capture();
    const fixtures_dir = path.dirname(screenshot_path);
    const labels = [{ dimension: "clarity", min_score: 5, max_score: 9 }];
    fs.writeFileSync(
      path.join(fixtures_dir, "one.json"),
      JSON.stringify({ id: "one", description: "d", screenshot: "shot.png", scenario_goal: "g", instruction: "i", labels }),
    );

    const res = await calibrateCriticTool.handler({ fixtures_dir });
    const reply = JSON.parse(res.content[0]!.text as string) as Record<string, unknown>;

    expect(reply).toMatchObject({ passed: false, total_cost_usd: 0 });
    expect((reply.warnings as string[])[0]).toMatch(/^1 of 1 samples got no score.*could not be reached/);
  });
});

describe("the error itself", () => {
  const ask = () => callVision({ model: DEFAULT_MODELS.critic, userPrompt: "p", imageBase64: "aGk=", maxTokens: 10 });

  it("keeps the client's error as its cause, and its words when it is described again", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(DNS)));

    const err = (await ask().catch((e: unknown) => e)) as Error;

    expect((err.cause as Error).message).toBe("Connection error.");
    expect(describeError(err)).toBe(err.message);
  });

  it("is left alone when the call was cancelled", async () => {
    const cancel = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: unknown, init?: RequestInit) => {
        cancel.abort("stop");
        return Promise.reject(init?.signal?.aborted ? new DOMException("This operation was aborted", "AbortError") : DNS);
      }),
    );

    const err = (await runInCallScope(cancel.signal, () => ask().catch((e: unknown) => e as Error))) as Error;

    expect(err.message).not.toMatch(/no answer in time|could not be reached/);
  });

  it("an answer that is an error is not called a network problem", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status: 401, headers: { "content-type": "application/json" } })),
    );

    const err = (await ask().catch((e: unknown) => e)) as Error;

    expect(describeError(err)).toMatch(/rejected ANTHROPIC_API_KEY/);
  });
});
