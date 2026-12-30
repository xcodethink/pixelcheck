/**
 * Opening an audit unit's browser context (src/core/browser/launch-context.ts)
 * on its own, with nothing attached to it.
 *
 * What the context is opened with (device, proxy, cookies, recordings) and
 * the teardown of a failed launch are covered through the session wrapper in
 * stagehand-wrapper.test.ts, which opens its browser here. This file covers
 * what the wrapper cannot show: no debugging port unless one is asked for,
 * and the order of a close.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Loaded here, and not within the time limit of the first test that needs it.
import "playwright-core";

import type { Persona } from "../src/core/types.js";

const seen = vi.hoisted(() => ({ args: [] as string[], order: [] as string[] }));

vi.mock("playwright", () => {
  const page = { video: () => ({ path: async () => "/tmp/clip.webm" }) };
  const context = {
    pages: () => [page],
    addCookies: async () => undefined,
    tracing: {
      start: async () => undefined,
      stop: async () => {
        seen.order.push("trace");
      },
    },
    close: async () => {
      seen.order.push("context");
    },
  };
  return {
    chromium: {
      launch: async (opts: { args: string[] }) => {
        seen.args = opts.args;
        return {
          newContext: async () => context,
          close: async () => {
            seen.order.push("browser");
          },
        };
      },
    },
  };
});

import { launchContext } from "../src/core/browser/launch-context.js";

const persona = {
  id: "u1",
  display_name: "T",
  country: "US",
  language: "en",
  locale: "en-US",
  timezone: "UTC",
  device_class: "desktop",
  payment_tier: "free",
  mental_model: "x",
  critical_concerns: [],
} as Persona;

let dir: string;
const originalFetch = globalThis.fetch;
const probe = vi.fn(async () => ({
  ok: true,
  json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9/devtools/browser/x" }),
}));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "launch-context-"));
  seen.args = [];
  seen.order = [];
  probe.mockClear();
  globalThis.fetch = probe as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});

const portArgs = (): string[] => seen.args.filter((a) => a.startsWith("--remote-debugging"));

describe("launchContext", () => {
  it("opens no debugging port unless asked, and probes for none", async () => {
    const opened = await launchContext({ persona, artifactsDir: dir });
    expect(seen.args.length).toBeGreaterThan(0);
    expect(portArgs()).toEqual([]);
    expect(opened.debuggingUrl).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });

  it("opens one and returns its address when asked", async () => {
    const opened = await launchContext({ persona, artifactsDir: dir, debuggingPort: true });
    expect(portArgs()).toEqual([expect.stringMatching(/^--remote-debugging-port=\d+$/)]);
    expect(opened.debuggingUrl).toBe("ws://127.0.0.1:9/devtools/browser/x");
  });

  it("finishes the trace, then disconnects what is attached, then closes the context and the browser", async () => {
    const opened = await launchContext({ persona, artifactsDir: dir, recordTrace: true });
    const video = await opened.close({
      beforeContextCloses: async () => {
        seen.order.push("attached");
        throw new Error("a failed disconnect does not stop the close");
      },
    });
    expect(video).toBe("/tmp/clip.webm");
    expect(seen.order).toEqual(["trace", "attached", "context", "browser"]);
  });

  it("discard closes both without keeping the trace", async () => {
    const opened = await launchContext({ persona, artifactsDir: dir, recordTrace: true });
    await opened.discard();
    expect(seen.order).toEqual(["context", "browser"]);
  });
});
