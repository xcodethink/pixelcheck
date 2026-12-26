/**
 * Long calls through the server's own dispatcher: a call that is not done in
 * time replies with the id of a job and goes on, `job_status` has its result
 * later, and `job_cancel` stops it. A call that is done in time replies as it
 * always did.
 *
 * The tools are stand-ins that end when the test says so; the first reply
 * comes after a few milliseconds instead of 45 seconds. Real browsers, real
 * tests and killed servers: tests/integration/jobs.test.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { callSignal } from "../src/core/call-scope.js";
import { chargeCompleted } from "../src/core/charged-call.js";
import { getCostGuard, _resetCostGuardForTests } from "../src/core/cost-guard.js";
import { hasProgressListener, reportProgress } from "../src/core/jobs/progress.js";
import { processJobs } from "../src/core/jobs/runner.js";
import { JobResultSchema, type JobResult } from "../src/core/result-schema.js";
import { FIRST_REPLY_MS, mayBecomeJob } from "../src/mcp/job-calls.js";
import type { ToolCallContext, ToolDefinition } from "../src/mcp/registry.js";
import type { ToolContent, ToolResult } from "../src/mcp/result.js";
import { ALL_TOOLS, makeCallToolHandler } from "../src/mcp/server.js";

const KEY = "sk-ant-test-not-a-real-key";
const MODEL = "claude-sonnet-4-6";

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-jobs-"));
  vi.stubEnv("PIXELCHECK_HOME", home);
  vi.stubEnv("ANTHROPIC_API_KEY", KEY);
  _resetCostGuardForTests();
});
afterEach(async () => {
  await processJobs().stopAll();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  _resetCostGuardForTests();
  fs.rmSync(home, { recursive: true, force: true });
});

type Reply = ToolResult<ToolContent>;
type Handler = ToolDefinition<ToolContent>["handler"];

const jobFolders = (): string[] => (fs.existsSync(path.join(home, "jobs")) ? fs.readdirSync(path.join(home, "jobs")) : []);
const textReply = (text: string, isError?: boolean): Reply => ({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A shipped tool with a handler of the test's own. */
function standIn(name: string, handler: Handler): ToolDefinition<ToolContent> {
  return { ...ALL_TOOLS.find((t) => t.name === name)!, handler };
}

interface CallOptions {
  signal?: AbortSignal;
  onProgress?: (params: Record<string, unknown>) => void;
}

/** The server with these stand-ins, and its own tools for the rest. */
function server(standIns: ToolDefinition<ToolContent>[], { firstReplyMs = 20, dataNotice = (_tool: string) => null as string | null, versionNotice = () => null as string | null } = {}) {
  const handle = makeCallToolHandler(
    { get: (name) => standIns.find((t) => t.name === name) ?? ALL_TOOLS.find((t) => t.name === name) },
    () => undefined,
    dataNotice,
    versionNotice,
    { firstReplyMs },
  );
  const call = (name: string, args: Record<string, unknown> = {}, { signal = new AbortController().signal, onProgress }: CallOptions = {}) =>
    handle({ method: "tools/call", params: { name, arguments: args } }, {
      signal,
      requestId: 1,
      ...(onProgress ? { _meta: { progressToken: 1 } } : {}),
      sendNotification: async ({ params }: { params: Record<string, unknown> }) => onProgress?.(params),
      sendRequest: async () => ({}),
    } as never) as unknown as Promise<Reply>;
  return {
    call,
    status: async (job_id: string, args = {}) => jobOf(await call("job_status", { job_id, ...args })),
    cancel: async (job_id: string) => jobOf(await call("job_cancel", { job_id })),
  };
}

/** What a reply says about a job, checked against the schema, and the blocks after it. */
function jobOf(reply: Reply): { job: JobResult; rest: ToolContent[]; isError?: boolean } {
  const [about, ...rest] = reply.content;
  const job = JobResultSchema.parse(JSON.parse((about as { text: string }).text));
  return { job, rest, ...(reply.isError === undefined ? {} : { isError: reply.isError }) };
}

/** A handler that ends when the test says so, and fails when it is stopped. */
function held(): { handler: Handler; started: Promise<ToolCallContext>; finish: (reply: Reply) => void; inside: (fn: () => unknown) => Promise<unknown> } {
  let finish!: (reply: Reply) => void;
  let begin!: (ctx: ToolCallContext) => void;
  const started = new Promise<ToolCallContext>((resolve) => (begin = resolve));
  const jobs: Array<() => void> = [];
  let wake = (): void => {};
  const inside = (fn: () => unknown): Promise<unknown> => new Promise((resolve, reject) => {
    jobs.push(() => {
      try {
        resolve(fn());
      } catch (err) {
        reject(err as Error);
      }
    });
    wake();
  });
  const handler: Handler = async (_args, ctx) => {
    const end = new Promise<Reply>((resolve, reject) => {
      finish = resolve;
      ctx!.signal.addEventListener("abort", () => reject(new Error("Target page, context or browser has been closed")));
    });
    let over = false;
    end.then(() => (over = true), () => (over = true)).finally(() => wake());
    begin(ctx!);
    void (async () => {
      while (!over) {
        jobs.shift()?.();
        if (jobs.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      }
    })();
    return end;
  };
  return { handler, started, finish: (reply) => finish(reply), inside };
}

describe("which calls go on as jobs", () => {
  const url = "https://example.com";
  it.each([
    ["run_tests", {}, true],
    ["run_tests", { wait: false }, true],
    ["run_tests", { wait: true }, false],
    ["audit_url", { url }, true],
    ["audit_url", { url, wait: true }, false],
    ["audit_url", { url, judge_by: "caller" }, false],
    ["explore_url", { url, goal: "g" }, true],
    ["diagnose", { url }, true],
    // The second call of a review the calling AI did opens no page and asks no model.
    ["diagnose", { judgement_id: "9f2c4a1be07d3355", answer: {} }, false],
    ["audit_url", { audit_id: "9f2c4a1be07d3355", answer: {} }, false],
    ["see", { url, goal: "Is there a price?" }, false],
    ["act", { url, steps: [{ type: "act", instruction: "buy" }] }, false],
    ["judge", { url }, false],
    ["compare", { a: { url }, b: { url } }, false],
    ["extract", { url }, false],
    ["job_status", {}, false],
    ["toString", {}, false],
  ] as Array<[string, Record<string, unknown>, boolean]>)("with a key: %s %j → %s", (tool, args, expected) => {
    expect(mayBecomeJob(tool, args)).toBe(expected);
  });

  it("without a key: run_tests only, because the others reply at once", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    for (const [tool, args] of [["audit_url", { url }], ["explore_url", { url, goal: "g" }], ["diagnose", { url }]] as const) expect(mayBecomeJob(tool, args), tool).toBe(false);
    expect(mayBecomeJob("run_tests", {})).toBe(true);
    // One that needs a key and has none is refused, not run.
    expect(mayBecomeJob("diagnose", { url, judge_by: "model" })).toBe(true);
  });

  it("are the ones that take `wait`, and only they", () => {
    const withWait = ALL_TOOLS.filter((t) => "wait" in (t.inputSchema.properties as object)).map((t) => t.name);
    expect(withWait.sort()).toEqual(["audit_url", "diagnose", "explore_url", "run_tests"]);
    for (const tool of ALL_TOOLS) expect(mayBecomeJob(tool.name, {}), tool.name).toBe(withWait.includes(tool.name));
  });

  it("reply before a client that gives up after a minute", () => {
    expect(FIRST_REPLY_MS).toBe(45_000);
  });
});

describe("a call that is done in time", () => {
  const notices = { dataNotice: () => "Page content was sent to the model.", versionNotice: () => "A newer version is installed." };
  const spend = async (): Promise<Reply> => {
    reportProgress({ done: 1, total: 2, partial: { passed: 1 } });
    chargeCompleted(MODEL, 1_000, 100);
    await sleep(5);
    return textReply(JSON.stringify({ schema_version: "3.0.0", status: "passed", ok: "ü€" }));
  };

  it.each([
    ["a reply", spend, "passed"],
    ["an error reply", async () => textReply("no page", true), "no page"],
    ["a throw", async () => Promise.reject(new Error("locator.click: Timeout 100ms exceeded\n  waiting for <b>")), "diagnose failed: Click on the target timed out"],
  ] as Array<[string, Handler, string]>)("replies with the same bytes as with `wait: true`, and leaves no record: %s", async (_what, handler, text) => {
    // Every kind of note the server adds: about an argument it does not have, a number out of range, and both notices.
    const args = { url: "https://example.com", colour: "red", timeout_ms: 1 };
    const { call } = server([standIn("diagnose", handler)], { firstReplyMs: 10_000, ...notices });
    // Fences have a new random token in every reply.
    const bytes = (reply: Reply): string => JSON.stringify(reply).replace(/UNTRUSTED:([0-9a-f]{8})/g, "UNTRUSTED:token").replace(/END:[0-9a-f]{8}/g, "END:token");
    const inTime = await call("diagnose", args);
    const waited = await call("diagnose", { ...args, wait: true });
    expect(bytes(inTime)).toBe(bytes(waited));
    for (const part of [text, "colour", "timeout_ms", "Page content was sent", "A newer version"]) expect(bytes(inTime)).toContain(part);
    expect(jobFolders()).toEqual([]);
  });

  it("takes as long as the work, not until the first reply is due", async () => {
    const { call } = server([standIn("run_tests", spend)], { firstReplyMs: 60_000 });
    const started = performance.now();
    await call("run_tests");
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("is waited for to the end with `wait: true`, however long it takes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { call } = server([standIn("run_tests", async () => (await sleep(29 * 60_000), textReply("done")))], { firstReplyMs: FIRST_REPLY_MS });
    let reply: Reply | undefined;
    void call("run_tests", { wait: true }).then((r) => (reply = r));
    await vi.advanceTimersByTimeAsync(29 * 60_000 - 1);
    expect(reply).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(reply).toEqual(textReply("done"));
    expect(jobFolders()).toEqual([]);
  });

  it("replies with its result at 45 s minus a moment, and with a job at 45 s", async () => {
    for (const [ms, isJob] of [[FIRST_REPLY_MS - 1, false], [FIRST_REPLY_MS + 1, true]] as const) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { call } = server([standIn("run_tests", async () => (await sleep(ms), textReply("done")))], { firstReplyMs: FIRST_REPLY_MS });
      let reply: Reply | undefined;
      void call("run_tests").then((r) => (reply = r));
      await vi.advanceTimersByTimeAsync(FIRST_REPLY_MS);
      expect(isJob ? jobOf(reply!).job.status : reply).toEqual(isJob ? "running" : textReply("done"));
      await vi.advanceTimersByTimeAsync(10);
      vi.useRealTimers();
    }
  });
});

describe("a call that is not done in time", () => {
  it("replies with a job, whose status has the progress and then the same reply", async () => {
    const work = held();
    const { call, status } = server([standIn("run_tests", work.handler)], { dataNotice: (tool) => (tool === "run_tests" ? "Page content was sent to the model." : null) });
    const first = await call("run_tests");
    const { job, rest, isError } = jobOf(first);
    expect(job).toMatchObject({ status: "running", tool: "run_tests", job_id: expect.stringMatching(/^j-[0-9a-f]{12}$/), done: 0, total: null, cost_usd: 0 });
    expect(job.message).toBe(
      "Not done after 0.02 s, so it goes on as a job. Not done yet. To see how it goes, call job_status with this job_id; wait_ms: 45000 has it wait for the end. job_cancel stops the job.",
    );
    expect(job).not.toHaveProperty("partial");
    expect({ rest, isError }).toEqual({ rest: [], isError: undefined });

    await work.inside(() => reportProgress({ done: 12, total: 40, doing: "running the tests", partial: { passed: 11, failed: 1 } }));
    expect((await status(job.job_id)).job).toMatchObject({ status: "running", done: 12, total: 40, doing: "running the tests", partial: { passed: 11, failed: 1 }, started_at: job.started_at });

    const waiting = status(job.job_id, { wait_ms: 10_000 });
    work.finish(textReply("40 passed"));
    const over = await waiting;
    expect(over.job).toMatchObject({ status: "completed", done: 12, total: 40, message: "Done. The reply of run_tests follows." });
    expect(over.job).not.toHaveProperty("partial");
    // The reply of the call, with the note about data that goes with it.
    expect(over.rest).toEqual([{ type: "text", text: "40 passed" }, { type: "text", text: "Page content was sent to the model." }]);
    expect(await status(job.job_id)).toEqual(over);
    expect(jobFolders()).toEqual([job.job_id]);
  });

  it.each([
    ["an error reply", async () => (await sleep(60), textReply("run_tests: no tests", true)), /^run_tests: no tests$/],
    ["a throw", async () => (await sleep(60), Promise.reject(new Error("spawn EMFILE"))), /^run_tests failed: spawn EMFILE/],
  ] as Array<[string, Handler, RegExp]>)("is failed when it ends in %s", async (_what, handler, text) => {
    const { call, status } = server([standIn("run_tests", handler)]);
    const { job } = jobOf(await call("run_tests"));
    const over = await status(job.job_id, { wait_ms: 10_000 });
    expect(over).toMatchObject({ isError: true, job: { status: "failed", message: "run_tests failed. Its reply follows." } });
    expect((over.rest[0] as { text: string }).text).toMatch(text);
  });

  it("keeps its cost run and its scope: what it spends later is its own, and no other call's", async () => {
    const work = held();
    const { call, status } = server([standIn("audit_url", work.handler), standIn("see", async () => textReply(JSON.stringify(getCostGuard().snapshot().run)))]);
    const { job } = jobOf(await call("audit_url", { url: "https://example.com" }));
    const usd = (await work.inside(() => chargeCompleted(MODEL, 1_000_000, 0))) as number;
    expect(usd).toBeGreaterThan(0);
    await work.inside(() => chargeCompleted(MODEL, 1_000_000, 0));

    expect((await work.inside(() => getCostGuard().snapshot().run)) as object).toMatchObject({ inputTokens: 2_000_000 });
    const [other] = (await call("see", { url: "https://example.com" })).content;
    expect(JSON.parse((other as { text: string }).text)).toMatchObject({ inputTokens: 0 });
    expect(await work.inside(() => callSignal() !== undefined && hasProgressListener())).toBe(true);
    expect((await status(job.job_id)).job.cost_usd).toBeCloseTo(2 * usd, 10);
    work.finish(textReply("audited"));
    expect((await status(job.job_id, { wait_ms: 5_000 })).job).toMatchObject({ status: "completed", cost_usd: 2 * usd });
  });

  it("sends no progress for a request that has its reply", async () => {
    const work = held();
    const seen: unknown[] = [];
    const { call } = server([standIn("run_tests", work.handler)]);
    const replying = call("run_tests", {}, { onProgress: (params) => seen.push(params.progress) });
    const ctx = await work.started;
    await ctx.sendProgress(1, 10);
    await replying;
    await ctx.sendProgress(2, 10);
    expect(seen).toEqual([1]);
    work.finish(textReply("done"));
  });

  it("goes on when the client cancels a request that has its reply, and stops when it cancels before", async () => {
    const after = held();
    const early = held();
    const { call, status } = server([standIn("run_tests", after.handler), standIn("audit_url", early.handler)], { firstReplyMs: 60 });
    const client = new AbortController();
    const { job } = jobOf(await call("run_tests", {}, { signal: client.signal }));
    client.abort("the client closed the conversation");
    await sleep(20);
    expect((await after.started).signal.aborted).toBe(false);
    after.finish(textReply("40 passed"));
    expect((await status(job.job_id, { wait_ms: 5_000 })).job.status).toBe("completed");

    const before = new AbortController();
    const cancelled = call("audit_url", { url: "https://example.com" }, { signal: before.signal });
    await early.started;
    before.abort("cancelled by the user");
    expect((await cancelled).isError).toBe(true);
    await sleep(80);
    expect(jobFolders()).toEqual([job.job_id]);
  });

  it("is queued while four others have the places, and keeps its own place after its reply", async () => {
    const works = Array.from({ length: 5 }, held);
    let next = 0;
    const { call, status, cancel } = server([standIn("audit_url", (args, ctx) => works[next++]!.handler(args, ctx))]);
    const jobs = await Promise.all(works.map(async () => jobOf(await call("audit_url", { url: "https://example.com" })).job));
    expect(jobs.map((j) => j.status)).toEqual(["running", "running", "running", "running", "queued"]);
    expect(jobs[4]!.message).toContain("It waits for a place: 4 calls that open pages run at once.");
    expect(next).toBe(4);
    works[0]!.finish(textReply("audited"));
    await works[4]!.started;
    expect((await status(jobs[4]!.job_id)).job.status).toBe("running");

    // One that is stopped while it waits never starts.
    const waiting = jobOf(await call("audit_url", { url: "https://example.com" })).job;
    expect(waiting.status).toBe("queued");
    expect((await cancel(waiting.job_id)).job.status).toBe("cancelled");
    for (const work of works.slice(1)) work.finish(textReply("audited"));
    await sleep(20);
    expect(next).toBe(5);
  });

  it("is still stopped by the time limit of its tool", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { call, status } = server([standIn("diagnose", held().handler)], { firstReplyMs: FIRST_REPLY_MS });
    let first: Reply | undefined;
    void call("diagnose", { url: "https://example.com", timeout_ms: 1000 }).then((r) => (first = r));
    await vi.advanceTimersByTimeAsync(FIRST_REPLY_MS);
    const { job } = jobOf(first!);
    expect(job.status).toBe("running");
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const over = await status(job.job_id);
    expect(over).toMatchObject({ isError: true, job: { status: "failed" } });
    expect((over.rest[0] as { text: string }).text).toMatch(/^diagnose failed: The call did not finish within \d+ s, so it was stopped/);
  });
});

describe("job_cancel", () => {
  it("stops the work, says what there was by then, and is not undone by a result", async () => {
    const work = held();
    const { call, status, cancel } = server([standIn("audit_url", work.handler)]);
    const { job } = jobOf(await call("audit_url", { url: "https://example.com" }));
    await work.inside(() => reportProgress({ done: 3, total: 40, partial: { actions: [{ type: "click", status: "ok" }] } }));
    const usd = await work.inside(() => chargeCompleted(MODEL, 1_000, 100));

    const stopped = await cancel(job.job_id);
    expect(stopped).toMatchObject({
      rest: [],
      job: { status: "cancelled", done: 3, total: 40, cost_usd: usd, partial: { actions: [{ type: "click", status: "ok" }] } },
    });
    expect(stopped.job.message).toBe(
      "Stopped, because job_cancel asked for it. What it had done on the site by then is done. cost_usd has the model calls that ended, not one that was under way.",
    );
    expect(stopped.isError).toBeUndefined();
    expect((await work.started).signal.aborted).toBe(true);
    expect((await status(job.job_id)).job.status).toBe("cancelled");

    const again = await cancel(job.job_id);
    expect(again.job.status).toBe("cancelled");
    expect(again.job.message).toMatch(/^It was over before, so nothing was stopped\./);
  });

  it("gives the result of a job that was done first", async () => {
    const work = held();
    const { call, cancel } = server([standIn("run_tests", work.handler)]);
    const { job } = jobOf(await call("run_tests"));
    work.finish(textReply("40 passed"));
    await sleep(10);
    const late = await cancel(job.job_id);
    expect(late).toMatchObject({ job: { status: "completed" }, rest: [{ type: "text", text: "40 passed" }] });
    expect(late.job.message).toMatch(/^It was over before, so nothing was stopped\. Done\./);
  });
});

describe("the arguments of the two tools", () => {
  it("are refused when they are wrong, and a wait too long is cut", async () => {
    const work = held();
    const { call, status } = server([standIn("run_tests", work.handler)]);
    const textOf = async (name: string, args: Record<string, unknown>): Promise<string> => {
      const reply = await call(name, args);
      expect(reply.isError).toBe(true);
      return (reply.content[0] as { text: string }).text;
    };
    for (const name of ["job_status", "job_cancel"]) {
      expect(await textOf(name, {})).toContain("job_id");
      expect(await textOf(name, { job_id: "../../etc" })).toBe(`${name} failed: \`job_id\` must be the one a reply gave: j- and 12 characters (0-9, a-f).`);
      expect(await textOf(name, { job_id: "j-000000000000" })).toMatch(new RegExp(`^${name} failed: There is no job j-000000000000\\.`));
      expect(await textOf(name, { job_id: "j-000000000000", id: 1 })).toContain("`id`");
    }
    const { job } = jobOf(await call("run_tests"));
    setTimeout(() => work.finish(textReply("done")), 20);
    const waited = await call("job_status", { job_id: job.job_id, wait_ms: 3_600_000 });
    expect(JSON.stringify(waited.content.at(-1))).toMatch(/wait_ms.*45,?000/);
    expect((await status(job.job_id)).job.status).toBe("completed");
  });
});

describe("the end of the server", () => {
  it("interrupts a job, and the next server says so with what there was", async () => {
    const work = held();
    const { call, status } = server([standIn("audit_url", work.handler)]);
    const { job } = jobOf(await call("audit_url", { url: "https://example.com" }));
    await work.inside(() => reportProgress({ done: 5, partial: { files: "reports/mcp/1" } }));
    await processJobs().stopAll();
    expect((await work.started).signal.aborted).toBe(true);
    const { job: found, rest } = await status(job.job_id);
    expect(found).toMatchObject({ status: "interrupted", done: 5, partial: { files: "reports/mcp/1" } });
    expect(found.message).toContain("It was not run again, which could have spent money or sent a form twice.");
    expect(rest).toEqual([]);
  });
});
