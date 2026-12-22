/**
 * The call scope carries a tool call's cancel signal to the code that
 * launches browsers, calls models and caches results.
 */

import * as http from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CallCancelledError,
  callScopedFetch,
  callSignal,
  cancelOr,
  isCallCancelled,
  runInCallScope,
  throwIfCallCancelled,
} from "../src/core/call-scope.js";

describe("call scope", () => {
  it("has no signal outside a call, and nothing is cancelled", async () => {
    expect(callSignal()).toBeUndefined();
    expect(isCallCancelled()).toBe(false);
    expect(() => throwIfCallCancelled()).not.toThrow();
    await runInCallScope(undefined, async () => {
      expect(callSignal()).toBeUndefined();
    });
  });

  it("carries the signal through awaits, and reports the cancel with its reason", async () => {
    const controller = new AbortController();
    await runInCallScope(controller.signal, async () => {
      await new Promise((r) => setTimeout(r, 1));
      expect(callSignal()).toBe(controller.signal);
      expect(isCallCancelled()).toBe(false);
      controller.abort("user pressed Esc");
      expect(isCallCancelled()).toBe(true);
      expect(() => throwIfCallCancelled()).toThrow(CallCancelledError);
      expect(() => throwIfCallCancelled()).toThrow(/user pressed Esc/);
    });
    expect(callSignal()).toBeUndefined();
  });

  it("keeps two calls running at once apart", async () => {
    const a = new AbortController();
    const b = new AbortController();
    const seen: Array<[string, boolean]> = [];
    await Promise.all([
      runInCallScope(a.signal, async () => {
        a.abort();
        await new Promise((r) => setTimeout(r, 5));
        seen.push(["a", isCallCancelled()]);
      }),
      runInCallScope(b.signal, async () => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(["b", isCallCancelled()]);
      }),
    ]);
    expect(Object.fromEntries(seen)).toEqual({ a: true, b: false });
  });
});

describe("cancelOr", () => {
  const failure = new Error("Target page, context or browser has been closed");

  it("keeps a failure outside a call, or in a call that has not been cancelled", async () => {
    expect(cancelOr(failure)).toBe(failure);
    await runInCallScope(new AbortController().signal, async () => {
      expect(cancelOr(failure)).toBe(failure);
    });
  });

  it("reports a failure caught after the call was cancelled as the cancel", async () => {
    const controller = new AbortController();
    controller.abort("over the time limit");
    await runInCallScope(controller.signal, async () => {
      const reported = cancelOr(failure);
      expect(reported).toBeInstanceOf(CallCancelledError);
      expect((reported as Error).message).toBe("The tool call was cancelled: over the time limit");
      const cancel = new CallCancelledError("earlier");
      expect(cancelOr(cancel)).toBe(cancel);
    });
  });
});

describe("callScopedFetch", () => {
  let server: http.Server;
  let url: string;
  let requests: number;
  let held: http.ServerResponse[];
  let closedEarly: number;

  beforeEach(async () => {
    requests = 0;
    closedEarly = 0;
    held = [];
    server = http.createServer((req, res) => {
      requests++;
      if (req.url === "/hold") {
        held.push(res);
        res.on("close", () => {
          if (!res.writableEnded) closedEarly++;
        });
        return;
      }
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });

  afterEach(async () => {
    for (const res of held) res.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("is plain fetch outside a call", async () => {
    const res = await callScopedFetch(`${url}/`);
    expect(await res.text()).toBe("ok");
    expect(requests).toBe(1);
  });

  it("does not start a request once the call is cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await runInCallScope(controller.signal, async () => {
      await expect(callScopedFetch(`${url}/`)).rejects.toThrow();
    });
    expect(requests).toBe(0);
  });

  it("aborts a request in flight when the call is cancelled", async () => {
    const controller = new AbortController();
    await runInCallScope(controller.signal, async () => {
      const pending = callScopedFetch(`${url}/hold`);
      while (requests === 0) await new Promise((r) => setTimeout(r, 5));
      controller.abort();
      await expect(pending).rejects.toThrow();
    });
    for (let i = 0; i < 100 && closedEarly === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(closedEarly).toBe(1);
  });

  it("still honours the signal of a Request passed without init", async () => {
    const call = new AbortController();
    const own = new AbortController();
    own.abort();
    await runInCallScope(call.signal, async () => {
      await expect(callScopedFetch(new Request(`${url}/`, { signal: own.signal }))).rejects.toThrow();
    });
    expect(requests).toBe(0);
  });

  it("still honours the caller's own signal inside a call", async () => {
    const call = new AbortController();
    const own = new AbortController();
    own.abort();
    await runInCallScope(call.signal, async () => {
      await expect(callScopedFetch(`${url}/`, { signal: own.signal })).rejects.toThrow();
    });
    expect(requests).toBe(0);
    expect(call.signal.aborted).toBe(false);
  });
});
