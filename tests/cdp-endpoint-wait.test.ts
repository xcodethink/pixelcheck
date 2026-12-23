/**
 * Waiting for a browser's debugging endpoint stops once the call is
 * cancelled, or an audit unit runs past its time limit: the browser has
 * been closed by then, so its endpoint will not come up.
 */
import * as net from "node:net";
import { describe, expect, it } from "vitest";

import { CallCancelledError, runInCallScope } from "../src/core/call-scope.js";
import { waitForCdpWsEndpoint } from "../src/core/stagehand-wrapper.js";

/** A port nothing listens on, so the endpoint never answers. */
async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("waiting for the debugging endpoint", () => {
  it("stops when the call is cancelled", async () => {
    const port = await unusedPort();
    const controller = new AbortController();
    const started = Date.now();
    const waiting = runInCallScope(controller.signal, () => waitForCdpWsEndpoint(port, 10_000));
    setTimeout(() => controller.abort("stopped by the test"), 200);
    await expect(waiting).rejects.toBeInstanceOf(CallCancelledError);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
