/**
 * PIXELCHECK_STEALTH and the audit browser session (src/core/stagehand-wrapper.ts).
 *
 * The stealth init script and the launch flags that hide automation are
 * applied only when PIXELCHECK_STEALTH is exactly "1". The persona's device
 * settings (user agent, viewport, pixel ratio, touch, locale, time zone) are
 * the same either way.
 *
 * Playwright and Stagehand are mocked the same way as in
 * stagehand-wrapper.test.ts, so no browser is launched; stealth-core runs
 * unmocked.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
// Loaded here, and not within the time limit of the first test that needs it.
import "playwright-core";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Persona } from "../src/core/types.js";

const mockState = vi.hoisted(() => ({
  capture: {
    launchCalls: [] as Array<{ args: string[]; opts: Record<string, unknown> }>,
    launchPersistentCalls: [] as Array<{ args: string[]; opts: Record<string, unknown> }>,
    newContextCalls: [] as Array<Record<string, unknown>>,
    addInitScriptCalls: [] as string[],
  },
}));

vi.mock("playwright", async () => {
  const makeFakeContext = () => {
    const fakePage = { video: () => ({ path: async () => null }) };
    return {
      pages: () => [fakePage],
      newPage: vi.fn(async () => fakePage),
      addInitScript: vi.fn(async (script: string) => {
        mockState.capture.addInitScriptCalls.push(script);
      }),
      addCookies: vi.fn(async () => undefined),
      tracing: { start: vi.fn(async () => undefined), stop: vi.fn(async () => undefined) },
      close: vi.fn(async () => undefined),
    };
  };
  const chromium = {
    launch: vi.fn(async (opts: Record<string, unknown>) => {
      mockState.capture.launchCalls.push({ args: (opts.args as string[]) ?? [], opts });
      const fakeContext = makeFakeContext();
      return {
        newContext: vi.fn(async (ctxOpts: Record<string, unknown>) => {
          mockState.capture.newContextCalls.push(ctxOpts);
          return fakeContext;
        }),
        close: vi.fn(async () => undefined),
      };
    }),
    launchPersistentContext: vi.fn(async (_dir: string, opts: Record<string, unknown>) => {
      mockState.capture.launchPersistentCalls.push({ args: (opts.args as string[]) ?? [], opts });
      return makeFakeContext();
    }),
  };
  return { chromium };
});

vi.mock("@browserbasehq/stagehand", async () => {
  class FakeStagehandV3 {
    constructor(_cfg: Record<string, unknown>) {}
    async init() {}
    async close() {}
    get metrics() {
      return Promise.resolve({ totalPromptTokens: 0, totalCompletionTokens: 0 });
    }
    act = vi.fn(async () => undefined);
    extract = vi.fn(async () => undefined);
    observe = vi.fn(async () => []);
  }
  return { Stagehand: FakeStagehandV3 };
});

import { createStagehandWrapper } from "../src/core/stagehand-wrapper.js";

const STEALTH_FLAGS = [
  "--disable-blink-features=AutomationControlled",
  "--disable-features=AutomationControlled",
];

/** The keys of the context options that make up the persona's device. */
const DEVICE_KEYS = [
  "viewport",
  "deviceScaleFactor",
  "hasTouch",
  "locale",
  "timezoneId",
  "extraHTTPHeaders",
] as const;

const originalFetch = globalThis.fetch;
const savedStealth = process.env.PIXELCHECK_STEALTH;
let scratch: string;

function phonePersona(): Persona {
  // ua_class picks one fixed profile, so two runs get the same device.
  return {
    id: "phone",
    display_name: "Phone user",
    country: "JP",
    language: "ja",
    locale: "ja-JP",
    timezone: "Asia/Tokyo",
    device_class: "mobile",
    ua_class: "iphone",
    payment_tier: "free",
    mental_model: "x",
    critical_concerns: [],
  } as Persona;
}

function setStealth(value: string | undefined): void {
  if (value === undefined) delete process.env.PIXELCHECK_STEALTH;
  else process.env.PIXELCHECK_STEALTH = value;
}

function resetCapture(): void {
  mockState.capture.launchCalls = [];
  mockState.capture.launchPersistentCalls = [];
  mockState.capture.newContextCalls = [];
  mockState.capture.addInitScriptCalls = [];
}

/** Launch args without the per-run debugging port. */
function argsWithoutPort(args: string[]): string[] {
  return args.filter((a) => !a.startsWith("--remote-debugging-port="));
}

function deviceOptions(opts: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(DEVICE_KEYS.map((k) => [k, opts[k]]));
}

async function runSession(
  stealth: string | undefined,
  userDataDir?: string,
): Promise<{ args: string[]; device: Record<string, unknown>; initScripts: string[] }> {
  resetCapture();
  setStealth(stealth);
  const w = await createStagehandWrapper({
    persona: phonePersona(),
    artifactsDir: fs.mkdtempSync(path.join(scratch, "run-")),
    ...(userDataDir ? { userDataDir } : {}),
  });
  await w.close();
  const c = mockState.capture;
  if (userDataDir) {
    const call = c.launchPersistentCalls[0]!;
    return { args: argsWithoutPort(call.args), device: deviceOptions(call.opts), initScripts: [...c.addInitScriptCalls] };
  }
  return {
    args: argsWithoutPort(c.launchCalls[0]!.args),
    device: deviceOptions(c.newContextCalls[0]!),
    initScripts: [...c.addInitScriptCalls],
  };
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "stagehand-stealth-"));
  globalThis.fetch = vi.fn(async () => ({
    ok: true,
    json: async () => ({ webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/browser/fake-guid" }),
  })) as unknown as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setStealth(savedStealth);
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("audit browser session — stealth is off unless PIXELCHECK_STEALTH=1", () => {
  it("injects no init script and drops the automation-hiding flags when the variable is unset", async () => {
    const run = await runSession(undefined);
    expect(run.initScripts).toEqual([]);
    for (const flag of STEALTH_FLAGS) expect(run.args).not.toContain(flag);
  });

  it("injects the stealth script and keeps the flags when it is 1", async () => {
    const run = await runSession("1");
    expect(run.initScripts).toHaveLength(1);
    expect(run.initScripts[0]).toContain("'webdriver'");
    expect(run.initScripts[0]).toContain("toDataURL");
    for (const flag of STEALTH_FLAGS) expect(run.args).toContain(flag);
  });

  it.each(["0", "true", "", "yes", " 1"])("stays off when it is %j", async (value) => {
    const run = await runSession(value);
    expect(run.initScripts).toEqual([]);
    for (const flag of STEALTH_FLAGS) expect(run.args).not.toContain(flag);
  });

  it("drops only the automation-hiding flags; every other launch arg is the same", async () => {
    const off = await runSession(undefined);
    const on = await runSession("1");
    expect(off.args).toEqual(on.args.filter((a) => !STEALTH_FLAGS.includes(a)));
  });
});

describe("audit browser session — the persona's device is the same with stealth on or off", () => {
  it("passes the same viewport, pixel ratio, touch, locale, time zone and headers to the context", async () => {
    const off = await runSession(undefined);
    const on = await runSession("1");
    expect(off.device).toEqual(on.device);
    // A phone persona, so the comparison is not between empty settings.
    expect(off.device.hasTouch).toBe(true);
    expect((off.device.deviceScaleFactor as number) > 1).toBe(true);
    expect(off.device.locale).toBe("ja-JP");
    expect(off.device.timezoneId).toBe("Asia/Tokyo");
  });

  it("passes the same user agent and language args to Chromium", async () => {
    const pick = (args: string[]) => args.filter((a) => a.startsWith("--user-agent=") || a.startsWith("--lang="));
    const off = await runSession(undefined);
    const on = await runSession("1");
    expect(pick(off.args)).toEqual(pick(on.args));
    expect(pick(off.args).find((a) => a.startsWith("--user-agent="))).toMatch(/iPhone/);
  });

  it("keeps the device settings on a persistent profile too", async () => {
    const userDataDir = fs.mkdtempSync(path.join(scratch, "profile-"));
    const off = await runSession(undefined, userDataDir);
    const on = await runSession("1", userDataDir);
    expect(off.device).toEqual(on.device);
    expect(off.device.hasTouch).toBe(true);
    expect(off.initScripts).toEqual([]);
    expect(on.initScripts).toHaveLength(1);
  });
});
