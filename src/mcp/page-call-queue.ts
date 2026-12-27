/**
 * How many tool calls that open pages the MCP server runs at once.
 *
 * Every call to a tool that opens pages starts its own browser (`compare`
 * starts two), so calls that arrived together each started one, however
 * many there were. The dispatcher now runs at most `MAX_PAGE_CALLS` of
 * them at once. A call that finds every place taken waits; waiting calls
 * start in the order they arrived, one each time a running call ends,
 * whether it returned or threw.
 *
 * A call holds one place for its whole run, whatever it opens inside.
 * Counting browsers instead would let two `compare` calls at the limit
 * each start one of their two browsers and then wait for ever for the
 * second.
 *
 * A call cancelled while it waits leaves the queue and fails with
 * `CallCancelledError` without starting. A call's own time limits
 * (`timeout_ms`, an audit unit's deadline) are set inside the tool, so
 * they start when the call starts, not when it arrived.
 *
 * Which tools wait is read from `requires.browser`. `doctor` launches a
 * browser to test the launch, so it waits too. Tools that open no page
 * (`list_personas`, `list_scenarios`, `list_capabilities`,
 * `get_last_report`, `calibrate_critic`) never wait.
 */

import { CallCancelledError } from "../core/call-scope.js";
import { isFollowUp } from "./judgement-reply.js";
import type { ToolRequirements } from "./registry.js";

/** How many calls to tools that open pages run at once. */
export const MAX_PAGE_CALLS = 4;

/** The part of a tool the queue reads. */
export interface QueuedTool {
  name?: string;
  requires?: Partial<ToolRequirements>;
}

/** Whether calls to `tool` wait for a place: the tool launches a browser. */
export function opensPages(tool: QueuedTool): boolean {
  return tool.requires?.browser === true;
}

interface Waiter {
  start: () => void;
}

/** The places for calls that open pages, and the calls waiting for one. */
export class PageCallQueue {
  private running = 0;
  private readonly waiting: Waiter[] = [];

  constructor(private readonly limit: number = MAX_PAGE_CALLS) {}

  /** Calls holding a place now. */
  get active(): number {
    return this.running;
  }

  /** Calls waiting for a place. */
  get queued(): number {
    return this.waiting.length;
  }

  /**
   * Run `fn` for one call to `tool` with `args`: at once when it opens no
   * page (the tool never does, or the call follows up on a judgement),
   * otherwise once a place is free. The place is given back when `fn`
   * settles. When `signal` aborts before the call gets a place, `fn` never
   * runs and the call fails with `CallCancelledError`.
   */
  async run<T>(
    tool: QueuedTool,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    if (!opensPages(tool) || isFollowUp(tool.name, args)) return fn();
    await this.take(signal);
    try {
      return await fn();
    } finally {
      this.giveBack();
    }
  }

  private take(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return Promise.reject(new CallCancelledError(signal.reason));
    if (this.running < this.limit && this.waiting.length === 0) {
      this.running += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const at = this.waiting.indexOf(waiter);
        if (at !== -1) this.waiting.splice(at, 1);
        reject(new CallCancelledError(signal?.reason));
      };
      const waiter: Waiter = {
        start: () => {
          signal?.removeEventListener("abort", onAbort);
          this.running += 1;
          resolve();
        },
      };
      this.waiting.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  private giveBack(): void {
    this.running -= 1;
    this.waiting.shift()?.start();
  }
}
