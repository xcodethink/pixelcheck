/**
 * A scenario step whose address PixelCheck refused is not retried.
 *
 * A visit step's `retry` re-runs the whole step. When the step failed
 * because the URL check or the network guard refused the address, the
 * policy is the same on the next attempt, so a retry only sends the
 * refused request again. The fake page fails its navigation the way those
 * refusals do, by error name.
 */
import { describe, expect, it, vi } from "vitest";

import { executeStep, type StepContext } from "../src/handlers/index.js";
import type { Persona, Scenario, Step } from "../src/core/types.js";

function refusingPage(name: string) {
  const goto = vi.fn(async () => {
    const err = new Error("Could not open http://127.0.0.1:3000/go: refused.");
    err.name = name;
    throw err;
  });
  return { goto, url: () => "about:blank", waitForTimeout: vi.fn(async () => undefined), on: vi.fn(), off: vi.fn() };
}

function context(page: ReturnType<typeof refusingPage>): StepContext {
  return {
    page,
    stagehand: {},
    recorder: { drainConsoleErrors: () => [], screenshot: vi.fn(async () => ({ filepath: "/tmp/x.png", sha256: "x" })) },
    persona: { id: "p1", country: "US", locale: "en-US", timezone: "UTC", device_class: "desktop", payment_tier: "free" } as unknown as Persona,
    scenario: { id: "s1", start_url: "http://127.0.0.1:3000/" } as unknown as Scenario,
    models: { default: "m", critic: "m", computerUse: "m" },
    store: {},
    criticResults: [],
    cost: { value: 0 },
    stripeSecrets: {},
    diffResults: [],
  } as unknown as StepContext;
}

describe("a visit step with retries", () => {
  it.each(["UnsafeUrlError", "GuardRefusedPageError"])("navigates once when it fails with %s", async (name) => {
    const page = refusingPage(name);
    const step = { id: "v1", type: "visit", url: "http://127.0.0.1:3000/go", retry: 2 } as Step;
    const r = await executeStep(step, context(page));
    expect(r.status).not.toBe("pass");
    expect(r.retries_used ?? 0).toBe(0);
    expect(page.goto).toHaveBeenCalledTimes(1);
  });

  it("still retries a failure that a second attempt can fix", { timeout: 15_000 }, async () => {
    const page = refusingPage("Error");
    const step = { id: "v1", type: "visit", url: "http://127.0.0.1:3000/go", retry: 1 } as Step;
    const r = await executeStep(step, context(page));
    expect(r.status).not.toBe("pass");
    expect(page.goto).toHaveBeenCalledTimes(2);
  });
});
