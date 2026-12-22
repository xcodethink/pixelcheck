/**
 * When Stagehand's init fails, `attachStagehandToCdp` closes the session
 * before it reports the error. That close talks to the browser, which may
 * be what stopped init, so it is waited for only up to the close limit.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { CLOSE_LIMIT_MS } from "../src/core/browser/close-on-cancel.js";
import { attachStagehandToCdp, type StagehandCtor } from "../src/core/stagehand-wrapper.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("attachStagehandToCdp when init fails", () => {
  it("stops waiting for Stagehand's close at the limit and reports the init error", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let closes = 0;
    class Stagehand {
      constructor(_config: unknown) {}
      init(): Promise<void> {
        return Promise.reject(new Error("init failed"));
      }
      close(_opts?: unknown): Promise<void> {
        closes++;
        return new Promise<void>(() => {});
      }
    }

    let outcome: string | undefined;
    void attachStagehandToCdp(Stagehand as unknown as StagehandCtor, "ws://127.0.0.1:9/devtools/browser/x", {}).then(
      () => {
        outcome = "attached";
      },
      (err: unknown) => {
        outcome = err instanceof Error ? err.message : String(err);
      },
    );

    await vi.advanceTimersByTimeAsync(CLOSE_LIMIT_MS - 1);
    expect(closes).toBe(1);
    expect(outcome).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe("init failed");
  });
});
