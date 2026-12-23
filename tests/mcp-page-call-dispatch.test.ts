/**
 * Calls to tools that open pages, sent together through the server's
 * `tools/call` handler: at most four reach their tool at once, a call
 * cancelled while it waits never reaches it, a failed call makes room for
 * the next, tools that open no page answer at once, and four `compare`
 * calls with other page calls behind them all finish.
 *
 * It drives the real MCP SDK client and server over an in-memory
 * transport, as `mcp-call-context.test.ts` does, with stand-in tools that
 * declare whether they launch a browser and wait on a promise the test
 * settles. The queue's own rules are checked in
 * `mcp-page-call-queue.test.ts`.
 */

import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";

import { makeCallToolHandler } from "../src/mcp/server.js";
import { ToolRegistry, type ToolDefinition } from "../src/mcp/registry.js";
import type { ToolContent } from "../src/mcp/result.js";

/** The number of page calls the server runs at once. */
const LIMIT = 4;

function tool(
  name: string,
  browser: boolean,
  handler: ToolDefinition<ToolContent>["handler"],
): ToolDefinition<ToolContent> {
  return {
    name,
    description: name,
    inputSchema: { type: "object", properties: { n: { type: "number" } } },
    kind: browser ? "primitive" : "meta",
    cacheable: false,
    costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
    sideEffects: browser ? ["navigation"] : [],
    requires: { apiKeys: [], browser },
    handler,
  };
}

async function connect(
  tools: ToolDefinition<ToolContent>[],
): Promise<{ client: Client; close: () => Promise<void> }> {
  const registry = new ToolRegistry<ToolContent>();
  registry.registerAll(tools);
  const server = new Server({ name: "pixelcheck-test", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(
    CallToolRequestSchema,
    makeCallToolHandler(
      registry,
      () => server.getClientVersion(),
      () => null,
      () => null,
    ),
  );
  const client = new Client({ name: "test-client", version: "1.0.0" });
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

/** Long enough for every message already sent to be handled. */
function quiet(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

/** The text blocks of a `tools/call` reply, joined. */
function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = "content" in result ? (result.content as Array<{ type: string; text?: string }>) : [];
  return content.map((c) => c.text ?? "").join("\n");
}

/**
 * A page tool whose calls each wait for their own gate. `started` lists
 * the `n` argument of each call that reached the tool, in order.
 */
function gatedPageTool(name = "see") {
  const started: number[] = [];
  const gates = new Map<number, ReturnType<typeof deferred<void>>>();
  let now = 0;
  let most = 0;
  const def = tool(name, true, async (args) => {
    const n = Number(args.n);
    started.push(n);
    now += 1;
    most = Math.max(most, now);
    const gate = deferred();
    gates.set(n, gate);
    try {
      await gate.promise;
    } finally {
      now -= 1;
    }
    return { content: [{ type: "text", text: `page ${n}` }] };
  });
  return { def, started, open: (n: number) => gates.get(n)!.resolve(), most: () => most };
}

describe("tools/call: page calls sent together", () => {
  it("runs four of six at once, in the order they arrived, and answers a tool that opens no page meanwhile", async () => {
    const page = gatedPageTool();
    const { client, close } = await connect([
      page.def,
      tool("list_personas", false, async () => ({ content: [{ type: "text", text: "personas" }] })),
    ]);
    try {
      const calls = [0, 1, 2, 3, 4, 5].map((n) => client.callTool({ name: "see", arguments: { n } }));
      await vi.waitFor(() => expect(page.started).toHaveLength(LIMIT));
      await quiet();
      expect(page.started).toEqual([0, 1, 2, 3]);

      // A tool that opens no page does not wait behind them.
      const meta = await client.callTool({ name: "list_personas", arguments: {} });
      expect(text(meta)).toBe("personas");
      expect(page.started).toEqual([0, 1, 2, 3]);

      page.open(2);
      await vi.waitFor(() => expect(page.started).toEqual([0, 1, 2, 3, 4]));
      page.open(0);
      await vi.waitFor(() => expect(page.started).toEqual([0, 1, 2, 3, 4, 5]));
      for (const n of [1, 3, 4, 5]) page.open(n);

      const replies = await Promise.all(calls);
      expect(replies.map(text)).toEqual([0, 1, 2, 3, 4, 5].map((n) => `page ${n}`));
      expect(page.most()).toBe(LIMIT);
    } finally {
      await close();
    }
  });

  it("never reaches the tool for a call cancelled while it waits", async () => {
    const page = gatedPageTool();
    const { client, close } = await connect([page.def]);
    try {
      const running = [0, 1, 2, 3].map((n) => client.callTool({ name: "see", arguments: { n } }));
      await vi.waitFor(() => expect(page.started).toHaveLength(LIMIT));

      const controller = new AbortController();
      const cancelled = client.callTool({ name: "see", arguments: { n: 4 } }, CallToolResultSchema, {
        signal: controller.signal,
      });
      const behind = client.callTool({ name: "see", arguments: { n: 5 } });
      await quiet();
      controller.abort("user pressed Esc");
      await expect(cancelled).rejects.toBeDefined();
      await quiet();

      // The place that frees goes to the call behind the cancelled one.
      page.open(0);
      await vi.waitFor(() => expect(page.started).toEqual([0, 1, 2, 3, 5]));
      for (const n of [1, 2, 3, 5]) page.open(n);
      await Promise.all([...running, behind]);
      await quiet();
      expect(page.started).not.toContain(4);
    } finally {
      await close();
    }
  });

  it("gives the place of a call that throws to the next one", async () => {
    const page = gatedPageTool();
    const failGate = deferred();
    const { client, close } = await connect([
      page.def,
      tool("judge", true, async () => {
        await failGate.promise;
        throw new Error("the page did not open");
      }),
    ]);
    try {
      const failing = client.callTool({ name: "judge", arguments: {} });
      const running = [0, 1, 2].map((n) => client.callTool({ name: "see", arguments: { n } }));
      await vi.waitFor(() => expect(page.started).toHaveLength(LIMIT - 1));
      const waiting = client.callTool({ name: "see", arguments: { n: 3 } });
      await quiet();
      expect(page.started).toEqual([0, 1, 2]);

      failGate.resolve();
      const failed = await failing;
      expect(failed.isError).toBe(true);
      expect(text(failed)).toMatch(/^judge failed: .*the page did not open/);
      await vi.waitFor(() => expect(page.started).toEqual([0, 1, 2, 3]));
      for (const n of [0, 1, 2, 3]) page.open(n);
      await Promise.all([...running, waiting]);
    } finally {
      await close();
    }
  });

  it("finishes four compare calls with other page calls behind them", async () => {
    // Each compare opens two pages at once and needs both open before it
    // can finish, as compare's two sides do.
    const release = deferred();
    let calls = 0;
    let mostCalls = 0;
    let browsers = 0;
    let mostBrowsers = 0;
    const order: string[] = [];
    const openBrowser = async (): Promise<() => void> => {
      browsers += 1;
      mostBrowsers = Math.max(mostBrowsers, browsers);
      await Promise.resolve();
      return () => {
        browsers -= 1;
      };
    };
    const track = async <T>(label: string, work: () => Promise<T>): Promise<T> => {
      order.push(label);
      calls += 1;
      mostCalls = Math.max(mostCalls, calls);
      try {
        return await work();
      } finally {
        calls -= 1;
      }
    };
    const { client, close } = await connect([
      tool("compare", true, async (args) =>
        track(`compare ${String(args.n)}`, async () => {
          const sides = await Promise.all([openBrowser(), openBrowser()]);
          await release.promise;
          for (const closeSide of sides) closeSide();
          return { content: [{ type: "text", text: "compared" }] };
        }),
      ),
      tool("see", true, async (args) =>
        track(`see ${String(args.n)}`, async () => {
          const closeIt = await openBrowser();
          await release.promise;
          closeIt();
          return { content: [{ type: "text", text: "seen" }] };
        }),
      ),
    ]);
    try {
      const all = [
        ...[0, 1, 2, 3].map((n) => client.callTool({ name: "compare", arguments: { n } })),
        ...[0, 1, 2].map((n) => client.callTool({ name: "see", arguments: { n } })),
      ];
      await vi.waitFor(() => expect(order).toHaveLength(LIMIT));
      await quiet();
      expect(order).toEqual(["compare 0", "compare 1", "compare 2", "compare 3"]);
      expect(browsers).toBe(8);

      release.resolve();
      const replies = await Promise.all(all);
      expect(replies.map(text)).toEqual([
        "compared",
        "compared",
        "compared",
        "compared",
        "seen",
        "seen",
        "seen",
      ]);
      expect(mostCalls).toBe(LIMIT);
      expect(mostBrowsers).toBe(8);
      expect(browsers).toBe(0);
    } finally {
      await close();
    }
  });
});
