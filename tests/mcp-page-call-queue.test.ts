/**
 * The queue that limits how many calls to tools that open pages run at
 * once: at most four, the rest in the order they arrived, a cancelled
 * waiter removed without starting, a place given back however a call
 * ends, and tools that open no page never waiting.
 *
 * The calls here are plain functions that wait on a promise the test
 * settles, so each case can say exactly which calls are running.
 * `mcp-page-call-dispatch.test.ts` checks the same rules through the
 * server's `tools/call` handler.
 */

import { describe, expect, it } from "vitest";

import { CallCancelledError } from "../src/core/call-scope.js";
import { MAX_PAGE_CALLS, opensPages, PageCallQueue } from "../src/mcp/page-call-queue.js";
import { ALL_TOOLS } from "../src/mcp/server.js";

/** A tool that launches a browser, and one that does not. */
const PAGE_TOOL = { requires: { browser: true } };
const META_TOOL = { requires: { browser: false } };

/** A promise and the functions that settle it. */
function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every callback already queued run, including chained ones. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Calls that each wait for their own gate, recording when they start. */
function gatedCalls(queue: PageCallQueue, count: number, offset = 0) {
  const started: number[] = [];
  const gates = Array.from({ length: count }, () => deferred());
  let now = 0;
  let most = 0;
  const calls = gates.map((gate, i) =>
    queue.run(PAGE_TOOL, undefined, async () => {
      started.push(offset + i);
      now += 1;
      most = Math.max(most, now);
      try {
        await gate.promise;
      } finally {
        now -= 1;
      }
      return offset + i;
    }),
  );
  return { started, gates, calls, most: () => most };
}

describe("PageCallQueue", () => {
  it("allows four calls at once", () => {
    expect(MAX_PAGE_CALLS).toBe(4);
  });

  it("runs at most four of six calls that arrive together", async () => {
    const queue = new PageCallQueue();
    const { started, gates, calls, most } = gatedCalls(queue, 6);
    await settle();
    expect(started).toEqual([0, 1, 2, 3]);
    expect(queue.active).toBe(4);
    expect(queue.queued).toBe(2);

    gates[0]!.resolve();
    await settle();
    expect(started).toEqual([0, 1, 2, 3, 4]);
    expect(queue.active).toBe(4);
    expect(queue.queued).toBe(1);

    for (const g of gates) g.resolve();
    expect(await Promise.all(calls)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(most()).toBe(4);
    expect(queue.active).toBe(0);
    expect(queue.queued).toBe(0);
  });

  it("starts waiting calls in the order they arrived, whichever call ends first", async () => {
    const queue = new PageCallQueue();
    const running = gatedCalls(queue, 4);
    const waiting = gatedCalls(queue, 4, 4);
    await settle();
    expect(running.started).toEqual([0, 1, 2, 3]);
    expect(waiting.started).toEqual([]);

    // End the running calls in an order unrelated to arrival.
    for (const [i, which] of [3, 1, 2, 0].entries()) {
      running.gates[which]!.resolve();
      await settle();
      expect(waiting.started).toEqual([4, 5, 6, 7].slice(0, i + 1));
    }
    for (const g of waiting.gates) g.resolve();
    await Promise.all([...running.calls, ...waiting.calls]);
  });

  it("removes a call cancelled while it waits, without starting it", async () => {
    const queue = new PageCallQueue();
    const running = gatedCalls(queue, 4);
    const controller = new AbortController();
    let cancelledRan = false;
    const cancelled = queue.run(PAGE_TOOL, controller.signal, async () => {
      cancelledRan = true;
      return "cancelled call ran";
    });
    const next = deferred<string>();
    let nextRan = false;
    const after = queue.run(PAGE_TOOL, undefined, async () => {
      nextRan = true;
      return next.promise;
    });
    await settle();
    expect(queue.queued).toBe(2);

    controller.abort("user pressed Esc");
    await expect(cancelled).rejects.toBeInstanceOf(CallCancelledError);
    await expect(cancelled).rejects.toThrow(/user pressed Esc/);
    expect(queue.queued).toBe(1);
    expect(queue.active).toBe(4);

    // The place that frees goes to the call behind it.
    running.gates[0]!.resolve();
    await settle();
    expect(nextRan).toBe(true);
    expect(cancelledRan).toBe(false);
    expect(queue.queued).toBe(0);
    expect(queue.active).toBe(4);

    next.resolve("done");
    for (const g of running.gates) g.resolve();
    await expect(after).resolves.toBe("done");
    await Promise.all(running.calls);
    expect(cancelledRan).toBe(false);
    expect(queue.active).toBe(0);
  });

  it("does not start a call that was cancelled before it arrived", async () => {
    const queue = new PageCallQueue();
    const controller = new AbortController();
    controller.abort();
    let ran = false;
    await expect(
      queue.run(PAGE_TOOL, controller.signal, async () => {
        ran = true;
      }),
    ).rejects.toBeInstanceOf(CallCancelledError);
    expect(ran).toBe(false);
    expect(queue.active).toBe(0);
    expect(queue.queued).toBe(0);
  });

  it("gives the place back when a call throws or rejects", async () => {
    const queue = new PageCallQueue();
    const failing = [
      queue.run(PAGE_TOOL, undefined, (): Promise<never> => {
        throw new Error("thrown before any await");
      }),
      queue.run(PAGE_TOOL, undefined, async () => {
        throw new Error("thrown after starting");
      }),
      queue.run(PAGE_TOOL, undefined, () => Promise.reject(new Error("rejected"))),
    ];
    const gate = deferred();
    const holding = queue.run(PAGE_TOOL, undefined, async () => {
      await gate.promise;
      throw new Error("failed while others waited");
    });
    const later = gatedCalls(queue, 4, 4);
    for (const call of failing) await expect(call).rejects.toThrow();
    await settle();
    // The three that failed made room for three of the four that waited.
    expect(later.started).toEqual([4, 5, 6]);

    gate.resolve();
    await expect(holding).rejects.toThrow("failed while others waited");
    await settle();
    expect(later.started).toEqual([4, 5, 6, 7]);

    for (const g of later.gates) g.resolve();
    await Promise.all(later.calls);
    expect(queue.active).toBe(0);
    expect(queue.queued).toBe(0);
  });

  it("never holds back a call to a tool that opens no page", async () => {
    const queue = new PageCallQueue();
    const running = gatedCalls(queue, 4);
    await settle();
    expect(queue.active).toBe(4);

    await expect(queue.run(META_TOOL, undefined, async () => "meta")).resolves.toBe("meta");
    await expect(queue.run({}, undefined, async () => "no requirements")).resolves.toBe("no requirements");
    expect(queue.queued).toBe(0);
    expect(queue.active).toBe(4);

    for (const g of running.gates) g.resolve();
    await Promise.all(running.calls);
  });
});

describe("which tools wait for a place", () => {
  it("is every shipped tool that launches a browser, and no other", () => {
    const waits = ALL_TOOLS.filter(opensPages).map((t) => t.name);
    expect(waits).toEqual([
      "audit_url",
      "explore_url",
      "see",
      "act",
      "handoff",
      "extract",
      "judge",
      "compare",
      "diagnose",
      "doctor",
      "run_tests",
    ]);
    const free = ALL_TOOLS.filter((t) => !opensPages(t)).map((t) => t.name);
    expect(free).toEqual([
      "session",
      "wait_for_human",
      "list_personas",
      "list_scenarios",
      "list_capabilities",
      "calibrate_critic",
      "get_last_report",
      "job_status",
      "job_cancel",
    ]);
  });
});
