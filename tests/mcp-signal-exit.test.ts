/**
 * The MCP server exits on SIGTERM and SIGHUP, also while a browser is open.
 *
 * Playwright listens for these signals while it has a browser open, and its
 * handler closes the browsers without exiting; with a listener present Node
 * no longer ends the process, so the server kept running. These tests use a
 * stand-in for `process`; tests/integration/mcp-sigterm.test.ts sends the
 * real signal to the real server with a real browser open.
 *
 * They run on a fake clock: on a slow machine a real 20 ms wait can take
 * longer than the 60 ms grace period, and the test then failed by chance.
 */

import { EventEmitter } from "node:events";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";

// A stand-in for the listener src/core/delete-at-exit.ts adds while a
// unit's browser profile is pending; the real one would act on the signal.
const deleteAtExitListener = vi.hoisted(() => () => {});
vi.mock("../src/core/delete-at-exit.js", () => ({
  isDeleteAtExitListener: (listener: unknown) => listener === deleteAtExitListener,
}));

import { exitOnStopSignals, type SignalTarget } from "../src/mcp/signal-exit.js";

const sleep = (ms: number) => vi.advanceTimersByTime(ms);

let uninstall: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  uninstall?.();
  uninstall = undefined;
  vi.useRealTimers();
});

function setup(opts: { graceMs?: number } = {}) {
  const target = new EventEmitter();
  const exits: number[] = [];
  uninstall = exitOnStopSignals({
    target: target as unknown as SignalTarget,
    exit: (code) => exits.push(code),
    graceMs: opts.graceMs ?? 2_000,
    pollMs: 5,
  });
  return { target, exits };
}

describe("exitOnStopSignals", () => {
  it("exits at once with 143 on SIGTERM when no browser is open", () => {
    const { target, exits } = setup();
    target.emit("SIGTERM", "SIGTERM");
    expect(exits).toEqual([143]);
  });

  it("exits with 129 on SIGHUP", () => {
    const { target, exits } = setup();
    target.emit("SIGHUP", "SIGHUP");
    expect(exits).toEqual([129]);
  });

  it("waits while a browser is closing and exits once it is closed", () => {
    const { target, exits } = setup();
    // What Playwright adds when it launches a browser.
    const browser = () => {};
    target.on("SIGTERM", browser);

    target.emit("SIGTERM", "SIGTERM");
    sleep(30);
    expect(exits).toEqual([]);

    // What Playwright does after the last browser has closed.
    target.off("SIGTERM", browser);
    sleep(30);
    expect(exits).toEqual([143]);
  });

  it("exits after the grace period when a browser does not close", () => {
    const { target, exits } = setup({ graceMs: 60 });
    target.on("SIGTERM", () => {});
    target.emit("SIGTERM", "SIGTERM");
    sleep(20);
    expect(exits).toEqual([]);
    sleep(80);
    expect(exits).toEqual([143]);
  });

  it("exits at once on a second signal", async () => {
    const { target, exits } = setup();
    target.on("SIGTERM", () => {});
    target.emit("SIGTERM", "SIGTERM");
    target.emit("SIGTERM", "SIGTERM");
    expect(exits).toEqual([143]);
  });

  it("does not wait for a listener that was there before it was installed", () => {
    const target = new EventEmitter();
    target.on("SIGTERM", () => {});
    const exits: number[] = [];
    uninstall = exitOnStopSignals({
      target: target as unknown as SignalTarget,
      exit: (code) => exits.push(code),
      pollMs: 5,
    });
    target.emit("SIGTERM", "SIGTERM");
    expect(exits).toEqual([143]);
  });

  it("removes its handlers when uninstalled", () => {
    const { target, exits } = setup();
    uninstall?.();
    uninstall = undefined;
    expect(target.listenerCount("SIGTERM")).toBe(0);
    expect(target.listenerCount("SIGHUP")).toBe(0);
    target.emit("SIGTERM", "SIGTERM");
    expect(exits).toEqual([]);
  });
});

describe("exitOnStopSignals and a pending browser profile", () => {
  it("does not take the listener that deletes the profile for a browser closing", () => {
    const { target, exits } = setup();
    target.on("SIGTERM", deleteAtExitListener);
    target.emit("SIGTERM", "SIGTERM");
    expect(exits).toEqual([143]);
  });
});
