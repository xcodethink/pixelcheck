/**
 * Every `tools/call` reaches its tool with a context: the cancel signal,
 * progress reporting, the client's name and version, the request id and a
 * deadline. A tool may also reply with an image.
 *
 * The first group drives the real MCP SDK client and server over an
 * in-memory transport, so cancellation, progress and result validation are
 * the SDK's own. The second checks `toolCallContext` with a hand-made
 * request context for the cases a real client does not produce on demand.
 */

import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  type Progress,
} from "@modelcontextprotocol/sdk/types.js";

import { withPersonaNotice } from "../src/mcp/helpers.js";
import { makeCallToolHandler, toolCallContext } from "../src/mcp/server.js";
import { ToolRegistry, type ToolCallContext, type ToolDefinition } from "../src/mcp/registry.js";
import type { ToolContent } from "../src/mcp/result.js";

/** A 1x1 transparent PNG. */
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function tool(
  name: string,
  handler: ToolDefinition<ToolContent>["handler"],
): ToolDefinition<ToolContent> {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
    kind: "meta",
    cacheable: false,
    costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
    sideEffects: [],
    requires: { apiKeys: [], browser: false },
    handler,
  };
}

async function connect(
  tools: ToolDefinition<ToolContent>[],
  notices: { data?: string; version?: string } = {},
): Promise<{ client: Client; close: () => Promise<void> }> {
  const registry = new ToolRegistry<ToolContent>();
  registry.registerAll(tools);
  const server = new Server(
    { name: "pixelcheck-test", version: "0.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(
    CallToolRequestSchema,
    makeCallToolHandler(
      registry,
      () => server.getClientVersion(),
      () => notices.data ?? null,
      () => notices.version ?? null,
    ),
  );
  const client = new Client({ name: "test-client", version: "9.9.9" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** A promise and the function that resolves it. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** A tool that waits until its call is aborted, then says so. */
function waitingTool(started: () => void, seen: ToolCallContext[]): ToolDefinition<ToolContent> {
  return tool("wait", async (_args, ctx) => {
    seen.push(ctx!);
    started();
    await new Promise<void>((resolve) => {
      if (ctx!.signal.aborted) resolve();
      ctx!.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return { content: [{ type: "text", text: "stopped" }] };
  });
}

/** Resolves when `signal` aborts; rejects after `ms`. */
function abortedWithin(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(() => reject(new Error(`signal not aborted within ${ms} ms`)), ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

describe("tools/call: the context a tool receives", () => {
  it("names the client, numbers the request and sets no deadline", async () => {
    const seen: ToolCallContext[] = [];
    const { client, close } = await connect([
      tool("probe", async (_args, ctx) => {
        seen.push(ctx!);
        return { content: [{ type: "text", text: "ok" }] };
      }),
    ]);
    try {
      await client.callTool({ name: "probe", arguments: {} });
      await client.callTool({ name: "probe", arguments: {} });
    } finally {
      await close();
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]!.clientInfo).toEqual({ name: "test-client", version: "9.9.9" });
    expect(["string", "number"]).toContain(typeof seen[0]!.requestId);
    expect(seen[0]!.requestId).not.toEqual(seen[1]!.requestId);
    expect(seen[0]!.deadline).toBe(Number.POSITIVE_INFINITY);
    expect(seen[0]!.signal.aborted).toBe(false);
  });

  it("reaches a tool behind the persona wrapper, as see, act and extract are", async () => {
    const seen: (ToolCallContext | undefined)[] = [];
    const { client, close } = await connect([
      tool(
        "wrapped",
        withPersonaNotice(async (_args, ctx) => {
          seen.push(ctx);
          return { content: [{ type: "text", text: "ok" }] };
        }),
      ),
    ]);
    try {
      await client.callTool({ name: "wrapped", arguments: {} });
    } finally {
      await close();
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]?.clientInfo).toEqual({ name: "test-client", version: "9.9.9" });
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends progress the client asked for, dropping reports that do not grow", async () => {
    const { client, close } = await connect([
      tool("steps", async (_args, ctx) => {
        await ctx!.sendProgress(1, 3, "opening");
        await ctx!.sendProgress(1, 3);
        await ctx!.sendProgress(0.5);
        await ctx!.sendProgress(Number.NaN);
        await ctx!.sendProgress(2, 3);
        await ctx!.sendProgress(3, 3, "done");
        return { content: [{ type: "text", text: "ok" }] };
      }),
    ]);
    const got: Progress[] = [];
    try {
      await client.callTool({ name: "steps", arguments: {} }, CallToolResultSchema, {
        onprogress: (p) => got.push(p),
      });
    } finally {
      await close();
    }
    expect(got).toEqual([
      { progress: 1, total: 3, message: "opening" },
      { progress: 2, total: 3 },
      { progress: 3, total: 3, message: "done" },
    ]);
  });

  it("aborts the signal when the client cancels the call", async () => {
    const seen: ToolCallContext[] = [];
    const started = deferred();
    const { client, close } = await connect([waitingTool(started.resolve, seen)]);
    try {
      const controller = new AbortController();
      const call = client.callTool({ name: "wait", arguments: {} }, CallToolResultSchema, {
        signal: controller.signal,
      });
      await started.promise;
      controller.abort("user pressed Esc");
      await expect(call).rejects.toBeDefined();
      await abortedWithin(seen[0]!.signal, 2000);
      expect(String(seen[0]!.signal.reason)).toContain("user pressed Esc");
    } finally {
      await close();
    }
  });

  it("aborts the signal when the connection closes", async () => {
    const seen: ToolCallContext[] = [];
    const started = deferred();
    const { client, close } = await connect([waitingTool(started.resolve, seen)]);
    const call = client.callTool({ name: "wait", arguments: {} }).catch(() => undefined);
    await started.promise;
    await close();
    await abortedWithin(seen[0]!.signal, 2000);
    await call;
  });
});

describe("tools/call: the reply", () => {
  it("passes an image through unchanged, with the server's notices after it", async () => {
    const { client, close } = await connect(
      [
        tool("shot", async () => ({
          content: [
            { type: "image", data: PNG_BASE64, mimeType: "image/png" },
            { type: "text", text: "caption" },
          ],
        })),
      ],
      { data: "data notice", version: "reconnect notice" },
    );
    try {
      const result = await client.callTool({ name: "shot", arguments: {} });
      expect(result.isError).toBeUndefined();
      expect(result.content).toEqual([
        { type: "image", data: PNG_BASE64, mimeType: "image/png" },
        { type: "text", text: "caption" },
        { type: "text", text: "data notice" },
        { type: "text", text: "reconnect notice" },
      ]);
    } finally {
      await close();
    }
  });

  it("answers an unknown tool and a thrown error with an error reply", async () => {
    const { client, close } = await connect([
      tool("boom", async () => {
        throw new Error("the page did not open");
      }),
    ]);
    try {
      const unknown = await client.callTool({ name: "nope", arguments: {} });
      expect(unknown.isError).toBe(true);
      expect(unknown.content).toEqual([{ type: "text", text: "unknown tool: nope" }]);

      const thrown = await client.callTool({ name: "boom", arguments: {} });
      expect(thrown.isError).toBe(true);
      const first = (thrown.content as Array<{ type: string; text?: string }>)[0]!;
      expect(first.type).toBe("text");
      expect(first.text).toMatch(/^boom failed: .*the page did not open/);
    } finally {
      await close();
    }
  });
});

type CallExtra = Parameters<typeof toolCallContext>[0];

function fakeExtra(opts: { progressToken?: string; send?: () => Promise<void> } = {}): {
  extra: CallExtra;
  controller: AbortController;
  send: ReturnType<typeof vi.fn>;
} {
  const controller = new AbortController();
  const send = vi.fn(opts.send ?? (async () => undefined));
  const extra = {
    signal: controller.signal,
    requestId: 7,
    sendNotification: send,
    sendRequest: vi.fn(),
    ...(opts.progressToken !== undefined ? { _meta: { progressToken: opts.progressToken } } : {}),
  } as unknown as CallExtra;
  return { extra, controller, send };
}

describe("toolCallContext", () => {
  it("sends nothing when the request carried no progress token", async () => {
    const { extra, send } = fakeExtra();
    await toolCallContext(extra, undefined).sendProgress(1, 2, "half");
    expect(send).not.toHaveBeenCalled();
  });

  it("sends the token, progress, total and message when it did", async () => {
    const { extra, send } = fakeExtra({ progressToken: "tok" });
    await toolCallContext(extra, undefined).sendProgress(1, 2, "half");
    expect(send).toHaveBeenCalledWith({
      method: "notifications/progress",
      params: { progressToken: "tok", progress: 1, total: 2, message: "half" },
    });
  });

  it("sends nothing once the call is cancelled", async () => {
    const { extra, controller, send } = fakeExtra({ progressToken: "tok" });
    const ctx = toolCallContext(extra, undefined);
    controller.abort();
    await ctx.sendProgress(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not fail the call when a report cannot be sent", async () => {
    const { extra } = fakeExtra({
      progressToken: "tok",
      send: async () => {
        throw new Error("transport closed");
      },
    });
    await expect(toolCallContext(extra, undefined).sendProgress(1)).resolves.toBeUndefined();
  });

  it("keeps only the client's name and version, and leaves clientInfo out when there is none", () => {
    const { extra } = fakeExtra();
    const named = toolCallContext(extra, { name: "claude-code", version: "2.1.0", title: "Claude Code" });
    expect(named.clientInfo).toEqual({ name: "claude-code", version: "2.1.0" });
    expect(named.requestId).toBe(7);
    expect(named.signal).toBe(extra.signal);
    expect("clientInfo" in toolCallContext(extra, undefined)).toBe(false);
  });
});
