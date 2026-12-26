/**
 * How the MCP server ends: calls in flight are cancelled, what outlives a
 * call is closed, and the process leaves once both are done, or when the
 * time it has for that is over.
 *
 * On a fake clock, with stand-ins for the process;
 * tests/integration/mcp-client-gone.test.ts ends a real server.
 */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Shutdown, watchForClient, type ClientInput } from "../src/mcp/shutdown.js";
import { exitOnStopSignals, STOP_GRACE_MS, type SignalTarget } from "../src/mcp/signal-exit.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

function setup() {
  const exits: number[] = [];
  const events: string[] = [];
  const shutdown = new Shutdown({
    exit: (code) => exits.push(code),
    flushed: async () => {
      events.push("flushed");
    },
  });
  shutdown.onStop(() => {
    events.push("stopped");
  });
  return { shutdown, exits, events };
}

/** A promise settled from outside. */
function pending<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

describe("Shutdown", () => {
  it("leaves without waiting for a timer when nothing is running", async () => {
    const { shutdown, exits, events } = setup();
    shutdown.leave("test", 0, 1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["stopped", "flushed"]);
    expect(exits).toEqual([0]);
  });

  it("waits for the calls in flight, which it has cancelled, and then leaves at once", async () => {
    const { shutdown, exits, events } = setup();
    const call = pending();
    void shutdown.track(call.promise);
    shutdown.leave("test", 0, 1_000);
    await vi.advanceTimersByTimeAsync(300);
    expect(events).toEqual(["stopped"]);
    expect(exits).toEqual([]);
    call.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([0]);
  });

  it("leaves when its time is over, whatever still runs", async () => {
    const { shutdown, exits } = setup();
    void shutdown.track(new Promise(() => undefined));
    shutdown.leave("test", 0, 400);
    await vi.advanceTimersByTimeAsync(399);
    expect(exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(exits).toEqual([0]);
  });

  it("waits for everything that is closed on stop, and one that fails does not keep it", async () => {
    const { shutdown, exits } = setup();
    const slow = pending();
    shutdown.onStop(() => Promise.reject(new Error("could not close")));
    shutdown.onStop(() => {
      throw new Error("could not even start");
    });
    shutdown.onStop(() => slow.promise);
    shutdown.leave("test", 0, 1_000);
    await vi.advanceTimersByTimeAsync(100);
    expect(exits).toEqual([]);
    slow.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([0]);
  });

  it("stops once and leaves once, however often it is told to", async () => {
    const { shutdown, exits, events } = setup();
    shutdown.leave("first", 0, 1_000);
    shutdown.leave("second", 1, 1_000);
    void shutdown.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events).toEqual(["stopped", "flushed"]);
    expect(exits).toEqual([0]);
  });

  it("passes a call's result and its failure through", async () => {
    const { shutdown } = setup();
    await expect(shutdown.track(Promise.resolve(7))).resolves.toBe(7);
    await expect(shutdown.track(Promise.reject(new Error("no")))).rejects.toThrow("no");
  });

  it("says that it is stopping, so that nothing new is started", () => {
    const { shutdown } = setup();
    expect(shutdown.stopping).toBe(false);
    void shutdown.stop();
    expect(shutdown.stopping).toBe(true);
  });
});

describe("watchForClient", () => {
  function watch(ppid: () => number) {
    const stdin = new EventEmitter();
    const gone: string[] = [];
    const dispose = watchForClient({
      stdin: stdin as unknown as ClientInput,
      ppid,
      pollMs: 2_000,
      onGone: (why) => gone.push(why),
    });
    return { stdin, gone, dispose };
  }

  it("says the client is gone when it closes the server's input", () => {
    const { stdin, gone } = watch(() => 10);
    stdin.emit("end");
    stdin.emit("close");
    expect(gone).toHaveLength(1);
  });

  it("also when the input closes without having ended", () => {
    const { stdin, gone } = watch(() => 10);
    stdin.emit("close");
    expect(gone).toHaveLength(1);
  });

  it("says so within two seconds when the parent process is another one", async () => {
    let ppid = 10;
    const { gone } = watch(() => ppid);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gone).toEqual([]);
    // Not always 1: a container or a session manager can adopt the process.
    ppid = 400;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(gone).toHaveLength(1);
  });

  it("does not take a parent that was 1 from the start for one that is gone", async () => {
    const { gone } = watch(() => 1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(gone).toEqual([]);
  });

  it("stops watching when told to", async () => {
    let ppid = 10;
    const { stdin, gone, dispose } = watch(() => ppid);
    dispose();
    ppid = 1;
    await vi.advanceTimersByTimeAsync(10_000);
    stdin.emit("end");
    expect(gone).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("exitOnStopSignals with work to finish", () => {
  function signals(finish: () => Promise<void>, graceMs = STOP_GRACE_MS) {
    const target = new EventEmitter();
    const exits: number[] = [];
    const uninstall = exitOnStopSignals({
      target: target as unknown as SignalTarget,
      exit: (code) => exits.push(code),
      graceMs,
      finish,
    });
    return { target, exits, uninstall };
  }

  it("gives it less time than a client gives the server before it kills it", () => {
    // Claude Code kills the server 0.5 s after the first signal.
    expect(STOP_GRACE_MS).toBeLessThanOrEqual(300);
  });

  it("exits as soon as the work is done", async () => {
    const work = pending();
    const { target, exits } = signals(() => work.promise);
    target.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(100);
    expect(exits).toEqual([]);
    work.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([143]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(exits).toEqual([143]);
  });

  it("exits when the time is over, and when the work fails", async () => {
    const stuck = signals(() => new Promise(() => undefined));
    stuck.target.emit("SIGHUP", "SIGHUP");
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS + 50);
    expect(stuck.exits).toEqual([129]);

    const failing = signals(() => Promise.reject(new Error("no")));
    failing.target.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(failing.exits).toEqual([143]);
  });

  it("handles SIGINT the same way, with its own exit code", async () => {
    const { target, exits } = signals(() => Promise.resolve());
    target.emit("SIGINT", "SIGINT");
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([130]);
  });

  it("does not cut the work short when a client goes on from SIGINT to SIGTERM", async () => {
    const work = pending();
    const { target, exits } = signals(() => work.promise);
    target.emit("SIGINT", "SIGINT");
    await vi.advanceTimersByTimeAsync(100);
    target.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(50);
    expect(exits).toEqual([]);
    work.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([130]);
  });
});
