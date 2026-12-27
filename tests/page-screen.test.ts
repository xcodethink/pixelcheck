/**
 * What our own connection to a page sets of its size and screen, and when.
 * What that does to a page is in tests/integration/zoom-keeps-page.test.ts.
 */
import type { Page } from "playwright";
import { describe, expect, it, vi } from "vitest";

import { captureArea, resizePage } from "../src/core/page-screen.js";

const SET = "Emulation.setDeviceMetricsOverride";
const CAPTURE = "Page.captureScreenshot";
const AREA = { x: 0, y: 0, width: 10, height: 10 };

/** A phone page that keeps what our connection sends, and takes a picture when the test says so. */
function fakePhone(size: { width: number; height: number }) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const pictures: Array<{ take: () => void; fail: () => void }> = [];
  const connected = { times: 0 };
  let now: { width: number; height: number } | null = size;
  const answers: Record<string, unknown> = {
    "Page.getFrameTree": { frameTree: { frame: { id: "main" } } },
    "Page.createIsolatedWorld": { executionContextId: 1 },
    "Runtime.evaluate": { result: { value: [3, 390, 844, "portrait-primary", 0] } },
    "Page.getLayoutMetrics": { visualViewport: { zoom: 1 } },
  };
  const send = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    sent.push({ method, params });
    if (method !== CAPTURE) return answers[method];
    return new Promise((resolve, reject) => pictures.push({ take: () => resolve({ data: "" }), fail: () => reject(new Error("no picture")) }));
  };
  const context = { newCDPSession: async () => ((connected.times += 1), { send, once: () => undefined }) };
  const page = { context: () => context, viewportSize: () => now, setViewportSize: async (to: typeof size) => void (now = to) };
  /** The sizes that our connection set, in order. */
  const sizes = (): string[] => sent.filter((s) => s.method === SET).map((s) => `${s.params.width}x${s.params.height}`);
  return { page: page as unknown as Page, sent, sizes, pictures, connected };
}

/** Start a picture. `ended` resolves when it has been taken or has failed. */
async function startPicture(phone: ReturnType<typeof fakePhone>): Promise<{ ended: Promise<unknown> }> {
  const ended = captureArea(phone.page, AREA, 2, true).catch(() => undefined);
  await vi.waitFor(() => expect(phone.pictures).toHaveLength(1));
  return { ended };
}

describe("the screen of a page", () => {
  it("is left to Playwright until a picture is taken of the page", async () => {
    const phone = fakePhone({ width: 390, height: 664 });
    await resizePage(phone.page, { width: 412, height: 915 });
    expect(phone.page.viewportSize()).toEqual({ width: 412, height: 915 });
    expect(phone.connected.times).toBe(0);
  });

  it("is what the page has already when a picture is taken", async () => {
    const phone = fakePhone({ width: 390, height: 664 });
    const { ended } = await startPicture(phone);
    const methods = phone.sent.map((s) => s.method);
    expect(methods.indexOf(SET)).toBe(methods.indexOf(CAPTURE) - 1);
    expect(phone.sent.find((s) => s.method === SET)!.params).toEqual({
      width: 390,
      height: 664,
      screenWidth: 390,
      screenHeight: 844,
      deviceScaleFactor: 3,
      mobile: true,
      screenOrientation: { type: "portraitPrimary", angle: 0 },
    });
    phone.pictures[0]!.take();
    await ended;
    expect(phone.sizes()).toEqual(["390x664"]);
  });

  it.each(["take", "fail"] as const)("is the newer one again after a picture that ended late: %s", async (end) => {
    const phone = fakePhone({ width: 390, height: 664 });
    const { ended } = await startPicture(phone);
    await resizePage(phone.page, { width: 844, height: 390 });
    expect(phone.sizes()).toEqual(["390x664", "844x390"]);
    phone.pictures[0]![end]();
    await ended;
    expect(phone.sizes()).toEqual(["390x664", "844x390", "844x390"]);
    expect(phone.sent.at(-1)!.params).toMatchObject({ screenWidth: 844, screenHeight: 390, screenOrientation: { type: "landscapePrimary", angle: 90 } });
  });
});
