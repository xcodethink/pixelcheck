/**
 * Waiting for a browser's debugging endpoint stops once the call is
 * cancelled, or an audit unit runs past its time limit: the browser has
 * been closed by then, so its endpoint will not come up.
 */
import { describe, expect, it } from "vitest";

import { CallCancelledError, runInCallScope } from "../src/core/call-scope.js";
import { waitForCdpWsEndpoint } from "../src/core/stagehand-wrapper.js";
import { CLOSED_PORT } from "./fixtures/closed-port.js";

describe("waiting for the debugging endpoint", () => {
  it("stops when the call is cancelled", async () => {
    const controller = new AbortController();
    const started = Date.now();
    const waiting = runInCallScope(controller.signal, () => waitForCdpWsEndpoint(CLOSED_PORT, 10_000));
    setTimeout(() => controller.abort("stopped by the test"), 200);
    await expect(waiting).rejects.toBeInstanceOf(CallCancelledError);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
