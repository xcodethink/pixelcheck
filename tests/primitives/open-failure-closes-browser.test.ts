/**
 * A primitive's default open path must close the browser it launched when
 * any later setup step throws.
 *
 * Why this exists: `see` / `act` / `extract` launch Chromium, then navigate.
 * The caller only receives `close()` when the open function returns, so a
 * navigation timeout used to throw past the launch and leave Chromium
 * running. Inside the long-lived MCP server that meant headless Chromium
 * processes alive 15-19 hours after a "Timeout 30000ms exceeded." result,
 * holding sockets (one of them triggered a macOS firewall prompt).
 *
 * Two layers:
 *   1. Real Chromium (`see`, `act` with the Playwright engine) against a
 *      local TCP server that accepts connections and never answers, so
 *      `page.goto` is guaranteed to time out. We wrap `chromium.launch` to
 *      keep a handle on every browser it returns and assert each one is
 *      disconnected afterwards.
 *   2. A stubbed Stagehand (`act` with the Stagehand engine, `extract`):
 *      its page's `goto` rejects, and we assert `close()` was called.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser } from "playwright";

// ─────────────────────────────────────────────────────────────
// Stagehand stub (layer 2). Hoisted so the dynamic import inside the
// primitives resolves to it.
// ─────────────────────────────────────────────────────────────

const stagehandState = vi.hoisted(() => ({
  instances: [] as Array<{ initCalls: number; closeCalls: number }>,
}));

vi.mock("@browserbasehq/stagehand", async () => {
  /** Anything-goes stub: unknown members are no-op async functions. */
  const stub = (own: Record<string, unknown>): Record<string, unknown> =>
    new Proxy(own, {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        if (prop === "then") return undefined; // not a thenable
        return () => Promise.resolve(undefined);
      },
    });

  class FakeStagehand {
    private readonly rec = { initCalls: 0, closeCalls: 0 };
    private readonly page = stub({
      goto: async () => {
        throw new Error("Timeout 30000ms exceeded.");
      },
    });
    private readonly ctx = stub({
      pages: () => [this.page],
    });
    constructor() {
      stagehandState.instances.push(this.rec);
    }
    async init() {
      this.rec.initCalls++;
    }
    get context() {
      return this.ctx;
    }
    async close() {
      this.rec.closeCalls++;
    }
  }
  return { Stagehand: FakeStagehand };
});

import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { extract } from "../../src/core/primitives/extract.js";

// ─────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────

let workspace: string;
let hangServer: net.Server;
let hangUrl: string;
const openSockets = new Set<net.Socket>();
let chromiumAvailable = false;

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "open-failure-"));

  // Accepts the TCP connection, never writes a byte: navigation can only
  // end by timing out.
  hangServer = net.createServer((socket) => {
    openSockets.add(socket);
    socket.on("close", () => openSockets.delete(socket));
  });
  await new Promise<void>((resolve) => hangServer.listen(0, "127.0.0.1", resolve));
  const { port } = hangServer.address() as net.AddressInfo;
  hangUrl = `http://127.0.0.1:${port}/`;

  try {
    const probe = await chromium.launch({ headless: true });
    await probe.close();
    chromiumAvailable = true;
  } catch {
    chromiumAvailable = false; // minimal CI without browsers
  }
}, 60_000);

afterAll(async () => {
  for (const s of openSockets) s.destroy();
  await new Promise<void>((resolve) => hangServer.close(() => resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  stagehandState.instances.length = 0;
});

/** Wrap the real `chromium.launch`, keeping every browser it returns. */
function trackLaunches(): Browser[] {
  const launched: Browser[] = [];
  const original = chromium.launch.bind(chromium);
  vi.spyOn(chromium, "launch").mockImplementation(async (...args) => {
    const b = await original(...args);
    launched.push(b);
    return b;
  });
  return launched;
}

// ─────────────────────────────────────────────────────────────
// Layer 1 — real Chromium
// ─────────────────────────────────────────────────────────────

describe("default open path closes Chromium when navigation times out (real browser)", () => {
  it("see", async () => {
    if (!chromiumAvailable) return;
    const launched = trackLaunches();

    const r = await see({
      url: hangUrl,
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 1500,
      cache: false,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/Timeout/i);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.isConnected()).toBe(false);
  }, 30_000);

  it("act (playwright engine)", async () => {
    if (!chromiumAvailable) return;
    const launched = trackLaunches();

    const r = await act({
      url: hangUrl,
      steps: [],
      engine: "playwright",
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 1500,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/Timeout/i);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.isConnected()).toBe(false);
  }, 30_000);
});

// ─────────────────────────────────────────────────────────────
// Layer 2 — Stagehand engine (stubbed)
// ─────────────────────────────────────────────────────────────

describe("Stagehand open path closes Stagehand when navigation fails", () => {
  it("act (stagehand engine)", async () => {
    const r = await act({
      url: "https://example.invalid/",
      steps: [],
      engine: "stagehand",
      artifactsRoot: workspace,
      timeoutMs: 1000,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/Timeout/i);
    expect(stagehandState.instances).toHaveLength(1);
    expect(stagehandState.instances[0]!.initCalls).toBe(1);
    expect(stagehandState.instances[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  });

  it("extract", async () => {
    const r = await extract({
      url: "https://example.invalid/",
      instruction: "anything",
      artifactsRoot: workspace,
      timeoutMs: 1000,
      cache: false,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/Timeout/i);
    expect(stagehandState.instances).toHaveLength(1);
    expect(stagehandState.instances[0]!.initCalls).toBe(1);
    expect(stagehandState.instances[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  });
});
