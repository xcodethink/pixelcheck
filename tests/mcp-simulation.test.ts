/**
 * `mocks` and `offline` belong to `see` and `act`. Any other tool would run
 * without them and report on the real site what its caller takes for a
 * simulation, so it is not run at all; the same goes for a scenario file.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { briefDiagnostics } from "../src/mcp/diagnostics-brief.js";
import { markPageText } from "../src/mcp/page-text.js";
import { loadScenarioFile } from "../src/core/scenario.js";
import { ALL_TOOLS, makeCallToolHandler } from "../src/mcp/server.js";
import { simulationNotice } from "../src/mcp/simulation.js";
import { seeTool } from "../src/mcp/tools/see.js";

const RULES = [{ url: "**/api/orders", status: 500 }];

async function call(name: string, args: Record<string, unknown>) {
  const tool = ALL_TOOLS.find((t) => t.name === name)!;
  const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "{}" }] }));
  const handle = makeCallToolHandler(
    { get: () => ({ ...tool, handler }) },
    () => undefined,
    () => null,
    () => null,
  );
  const reply = (await handle({ method: "tools/call", params: { name, arguments: args } }, {
    signal: new AbortController().signal,
    requestId: 1,
    sendNotification: async () => {},
    sendRequest: async () => ({}) as never,
  } as never)) as { isError?: boolean; content: Array<{ text: string }> };
  return { ran: handler.mock.calls.length > 0, isError: reply.isError === true, text: reply.content.map((c) => c.text).join("\n") };
}

const TAKES = new Set(["see", "act"]);

describe("tools without a simulated network", () => {
  const others = ALL_TOOLS.map((t) => t.name).filter((n) => !TAKES.has(n));

  it.each(others)("%s is not run with mocks or offline", async (name) => {
    for (const args of [{ mocks: RULES }, { mocks: [] }, { offline: true }]) {
      const reply = await call(name, { url: "http://localhost:3000/", ...args });
      expect(reply).toMatchObject({ ran: false, isError: true });
      expect(reply.text).toContain(`\`${Object.keys(args)[0]}\``);
    }
  });

  it("holds for one page of a compare too", async () => {
    const page = { url: "http://localhost:3000/" };
    expect(await call("compare", { a: page, b: { ...page, mocks: RULES } })).toMatchObject({ ran: false, isError: true });
    expect(await call("compare", { a: { ...page, offline: true }, b: page })).toMatchObject({ ran: false, isError: true });
    expect((await call("compare", { a: page, b: page })).ran).toBe(true);
  });

  it("are run without them", async () => {
    expect((await call("audit_url", { url: "http://localhost:3000/", mocks: null })).ran).toBe(true);
  });

  it("does not hold for see", async () => {
    expect((await call("see", { url: "http://localhost:3000/", mocks: RULES, offline: true })).ran).toBe(true);
  });
});

describe("see", () => {
  it("checks the address before the rules, and both before it opens a browser", async () => {
    const wrong = [{ url: "**/a" }];
    await expect(seeTool.handler({ url: "http://10.0.0.5/", mocks: wrong }, undefined as never)).rejects.toThrow(/private/i);
    await expect(seeTool.handler({ url: "http://localhost:3000/", mocks: wrong }, undefined as never)).rejects.toThrow(/`mocks\[0\]`/);
    await expect(seeTool.handler({ url: "http://localhost:3000/", mocks: "x" }, undefined as never)).rejects.toThrow(/`mocks` must be a list/);
  });
});

it("tells a session that the rules stay", () => {
  const mocks = { active: ["** → 200"], used: [], unused: ["** → 200"] };
  expect(simulationNotice({ mocks }, { session: "a" })).toMatch(/stay in this session/);
  expect(simulationNotice({ mocks }, {})).not.toMatch(/session/);
  expect(simulationNotice({}, { session: "a" })).toBeNull();
});

describe("a scenario file", () => {
  it.each([
    ["mocks", 'mocks:\n  - url: "**/a"\n    status: 500\n'],
    ["offline", "offline: true\n"],
  ])("with %s does not load", (field, line) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-scenario-"));
    const file = path.join(dir, "x.yaml");
    const plain = "id: x\nname: X\npriority: P0\ngoal: g\napplies_to:\n  personas: [a]\nsteps:\n  - id: a\n    type: visit\n    url: http://localhost:3000/\n";
    try {
      fs.writeFileSync(file, plain);
      expect(loadScenarioFile(file).id).toBe("x");
      fs.writeFileSync(file, plain + line);
      expect(() => loadScenarioFile(file)).toThrow(new RegExp(`Invalid scenario x\\.yaml: \`${field}\``));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what a rule answered, in the reply", () => {
  const RULE = "**/api/orders → 500";
  const RESULT = {
    url_final: "https://shop.example/",
    title: "Shop",
    mocks: { active: [RULE], used: [{ rule: RULE, method: "GET", count: 1 }], unused: [] },
  };

  it("is marked among the failed requests a short diagnostics names", () => {
    const network = {
      request_count: 3,
      failure_count: 1,
      requests: [
        { url: "https://shop.example/api/orders", method: "GET", status: 500, duration_ms: 1, size_bytes: 1, mocked: true as const },
        { url: "https://shop.example/api/other", method: "GET", status: 500, duration_ms: 1, size_bytes: 1 },
      ],
      failures: [{ url: "https://shop.example/api/dead", method: "GET", error_text: "net::ERR_CONNECTION_FAILED", mocked: true as const }],
    };
    expect(briefDiagnostics({ collected_at: "always", network }, "/tmp/d.json").failures).toEqual([
      { url: "https://shop.example/api/orders", status: 500, mocked: true },
      { url: "https://shop.example/api/other", status: 500 },
      { url: "https://shop.example/api/dead", error: "net::ERR_CONNECTION_FAILED", mocked: true },
    ]);
  });

  it("is the caller's own text, so it is not marked as the page's", () => {
    const marked = markPageText(RESULT);
    expect(marked.title).toContain("UNTRUSTED");
    expect(marked.mocks).toEqual(RESULT.mocks);
  });
});
