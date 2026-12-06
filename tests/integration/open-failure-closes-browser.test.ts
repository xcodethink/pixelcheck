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
 * Runs in the integration suite (`npm run test:integration`), where CI
 * installs Chromium. It used to sit in the default suite behind a "no
 * Chromium, return early" guard, which made the real-browser cases report
 * as passed on CI runners that have no browser.
 *
 * Two layers:
 *   1. Real Chromium (`see`, `act` with the Playwright engine) against a
 *      local TCP server that accepts connections and never answers, so
 *      `page.goto` is guaranteed to time out. We wrap `chromium.launch` to
 *      keep a handle on every browser it returns and assert each one is
 *      disconnected afterwards.
 *   2. The Stagehand engine (`act` with the Stagehand engine, `extract`).
 *      Playwright launches the browser and opens the page; Stagehand is
 *      attached afterwards over CDP. Stagehand itself is stubbed (no model,
 *      no CDP), the browser is real. We assert the browser is closed when
 *      navigation times out (Stagehand is never constructed) and when
 *      Stagehand's init fails after the page opened (Stagehand is closed
 *      too).
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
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
  /** When set, `init()` rejects with this message. */
  initError: undefined as string | undefined,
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
    private readonly ctx = stub({
      pages: () => [],
    });
    constructor() {
      stagehandState.instances.push(this.rec);
    }
    async init() {
      this.rec.initCalls++;
      if (stagehandState.initError) throw new Error(stagehandState.initError);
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
let okServer: http.Server;
let okUrl: string;
const openSockets = new Set<net.Socket>();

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

  // Answers at once, so the page opens and the failure lands in Stagehand.
  okServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><title>ok</title><h1>ok</h1>");
  });
  await new Promise<void>((resolve) => okServer.listen(0, "127.0.0.1", resolve));
  okUrl = `http://127.0.0.1:${(okServer.address() as net.AddressInfo).port}/`;

}, 60_000);

afterAll(async () => {
  for (const s of openSockets) s.destroy();
  await new Promise<void>((resolve) => hangServer.close(() => resolve()));
  await new Promise<void>((resolve) => okServer.close(() => resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  stagehandState.instances.length = 0;
  stagehandState.initError = undefined;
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
// Layer 2 — Stagehand engine (real browser, stubbed Stagehand)
// ─────────────────────────────────────────────────────────────

describe("Stagehand open path closes the browser when opening fails", () => {
  it("act (stagehand engine): navigation times out", async () => {
    const launched = trackLaunches();

    const r = await act({
      url: hangUrl,
      steps: [],
      engine: "stagehand",
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 1500,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/Timeout/i);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.isConnected()).toBe(false);
    // Navigation fails before Stagehand is attached.
    expect(stagehandState.instances).toHaveLength(0);
  }, 30_000);

  it("extract: navigation times out", async () => {
    const launched = trackLaunches();

    const r = await extract({
      url: hangUrl,
      instruction: "anything",
      artifactsRoot: workspace,
      waitFor: "domcontentloaded",
      timeoutMs: 1500,
      cache: false,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/Timeout/i);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.isConnected()).toBe(false);
    expect(stagehandState.instances).toHaveLength(0);
  }, 30_000);

  it("act (stagehand engine): Stagehand init fails after the page opened", async () => {
    const launched = trackLaunches();
    stagehandState.initError = "stagehand init failed (stub)";

    const r = await act({
      url: okUrl,
      steps: [],
      engine: "stagehand",
      artifactsRoot: workspace,
      waitFor: "load",
      timeoutMs: 5000,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/stagehand init failed/);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.isConnected()).toBe(false);
    expect(stagehandState.instances).toHaveLength(1);
    expect(stagehandState.instances[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("extract: Stagehand init fails after the page opened", async () => {
    const launched = trackLaunches();
    stagehandState.initError = "stagehand init failed (stub)";

    const r = await extract({
      url: okUrl,
      instruction: "anything",
      artifactsRoot: workspace,
      waitFor: "load",
      timeoutMs: 5000,
      cache: false,
    });

    expect(r.status).toBe("error");
    expect(r.error).toMatch(/stagehand init failed/);
    expect(launched).toHaveLength(1);
    expect(launched[0]!.isConnected()).toBe(false);
    expect(stagehandState.instances).toHaveLength(1);
    expect(stagehandState.instances[0]!.closeCalls).toBeGreaterThanOrEqual(1);
  }, 30_000);
});
