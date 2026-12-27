/**
 * Chromium's remote debugging port: choosing one, and waiting for it to
 * answer.
 *
 * Only the natural-language component needs it: Stagehand v3 attaches to a
 * browser over this port and has no other way in. While the browser is open,
 * any program on this machine can connect to the port, so nothing else opens
 * one; Playwright itself drives the browser over a pipe.
 */
import * as net from "node:net";

import { throwIfCallCancelled } from "../call-scope.js";
import { getLogger } from "../logger.js";

const log = getLogger("debugging-port");
let noticeGiven = false;

/**
 * Ports handed out by reserveDebuggingPort() but not yet confirmed bound by
 * the Chromium instance that asked for them. The OS won't return the same
 * port to two *simultaneously open* listeners, but once we close our
 * probe listener the freed ephemeral port can be re-handed to another
 * unit's reserveDebuggingPort() before this unit's Chromium binds it — and
 * the tool fans units out in parallel. Reserving here lets concurrent callers
 * skip a port that's mid-handoff.
 */
const reservedPorts = new Set<number>();

export interface ReservedPort {
  port: number;
  /** The launch switch that opens the port. */
  arg: string;
  /**
   * Stop reserving the number, once Chromium owns the port or is gone. Only
   * the first call does anything: a second one, made once the browser has
   * closed and the OS may have handed the number to another unit, would drop
   * that unit's reservation.
   */
  release(): void;
}

/**
 * Ask the OS for an unused TCP port and reserve it process-locally so a
 * concurrent unit doesn't pick the same just-freed port. There is still a
 * tiny race against an *external* process binding the port between our
 * close and Chromium's bind, but the in-process collision (the realistic
 * one under our own fan-out) is closed. The caller must release it once
 * Chromium owns the port (or on launch failure). The first call in a process
 * logs what an open port means.
 */
export async function reserveDebuggingPort(): Promise<ReservedPort> {
  if (!noticeGiven) {
    noticeGiven = true;
    log.info(
      "Natural-language steps drive the browser through a local debugging port. Until the browser closes, " +
        "any program on this computer can connect to it. Runs without such steps open no port.",
    );
  }
  const port = await freePort();
  let released = false;
  return {
    port,
    arg: `--remote-debugging-port=${port}`,
    release: () => {
      if (released) return;
      released = true;
      reservedPorts.delete(port);
    },
  };
}

function freePort(maxTries = 20): Promise<number> {
  return new Promise((resolve, reject) => {
    const attempt = (triesLeft: number): void => {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr !== "object") {
          srv.close();
          reject(new Error("no free port: server.address() returned null"));
          return;
        }
        const port = addr.port;
        if (reservedPorts.has(port) && triesLeft > 0) {
          // Collided with an in-flight reservation — release the probe
          // socket and try for a different port.
          srv.close(() => attempt(triesLeft - 1));
          return;
        }
        reservedPorts.add(port);
        srv.close(() => resolve(port));
      });
    };
    attempt(maxTries);
  });
}

/**
 * Probe `http://localhost:<port>/json/version` until Chromium's CDP HTTP
 * endpoint responds, then return its `webSocketDebuggerUrl`. Stagehand
 * v3's `cdpUrl` connect path requires a WebSocket URL (not HTTP; the
 * http:// form is silently rejected with a 404) — the connection is raw
 * CDP-over-WebSocket. Chromium's `--remote-debugging-port=N` flag advertises
 * the right ws URL inside the /json/version response payload.
 */
export async function waitForCdpWsEndpoint(
  port: number,
  timeoutMs = 10_000,
): Promise<string> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // A cancelled call (or a unit past its time limit) has closed the
    // browser: its endpoint will not come up, so stop waiting for it.
    throwIfCallCancelled();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) {
        const data = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
      }
    } catch {
      // Not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `Chromium CDP endpoint at port ${port} did not advertise a webSocketDebuggerUrl within ${timeoutMs}ms`,
  );
}
