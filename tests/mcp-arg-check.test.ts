/**
 * The argument check: a call whose arguments do not match the tool's input
 * schema runs as before, and the reply now says which arguments the tool
 * could not use. A tool that sets `strictArgs` is refused instead.
 *
 * The first group checks `argProblems` against the real tool definitions,
 * case by case, including the silent cases the tools used to have. The
 * second drives the real MCP SDK client and server over an in-memory
 * transport, to check where the list goes in the reply and that the tool
 * still receives its arguments untouched.
 */

import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { toMcpTool } from "../src/mcp/annotations.js";
import { argNotice, argProblems, unmatchedNotice } from "../src/mcp/arg-check.js";
import { ToolRegistry, type ToolDefinition } from "../src/mcp/registry.js";
import type { ToolContent } from "../src/mcp/result.js";
import { ALL_TOOLS, makeCallToolHandler } from "../src/mcp/server.js";
import { actTool } from "../src/mcp/tools/act.js";
import { judgeTool } from "../src/mcp/tools/judge.js";
import { seeTool } from "../src/mcp/tools/see.js";

function real(name: string): ToolDefinition<ToolContent> {
  const tool = ALL_TOOLS.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

function problems(name: string, args: Record<string, unknown>): string[] {
  return argProblems(real(name), args);
}

/** What a `see` reply looks like, as a caller would pass it on as `capture`. */
const SEE_RESULT = {
  schema_version: "2.0.0",
  ok: true,
  url_input: "https://example.com",
  url_final: "https://example.com/",
  title: "Example",
  screenshot_path: "/tmp/see/screenshot.png",
  loaded_at: "2026-12-12T00:00:00.000Z",
  dom: { headings: ["h1: Example"] },
  console: { errors: [] },
};

describe("argProblems on the real tools", () => {
  it("finds nothing in valid calls to each of the 20 tools", () => {
    const valid: Record<string, Record<string, unknown>> = {
      audit_url: { url: "https://example.com", persona: "x", budget_usd: 1, cost_mode: "economy", wait: true },
      explore_url: { url: "https://example.com", goal: "find pricing", success_criteria: ["sees a price"], max_actions: 5 },
      see: {
        url: "https://example.com",
        goal: "Is there a price?",
        persona: "x",
        wait_for: "networkidle",
        viewport_width: 390,
        viewport_height: 844,
        full_page: false,
        include_dom: true,
        include_console: true,
        timeout_ms: 1000,
        headless: true,
        cache: false,
        cache_bust: true,
        cache_ttl_ms: 1,
      },
      act: {
        url: "https://example.com",
        steps: [
          { type: "goto", url: "https://example.com/a", wait_for: "load", timeout_ms: 1000 },
          { type: "click", selector: "#buy" },
          { type: "fill", selector: "#q", value: "x" },
          { type: "press", key: "Enter" },
          { type: "wait", ms: 10 },
          { type: "wait_for", selector: ".done", state: "visible" },
          { type: "scroll", to_bottom: true },
          { type: "screenshot", label: "end", full_page: true },
        ],
        engine: "playwright",
        stop_on_error: false,
      },
      session: { action: "close", session: "shop" },
      handoff: { session: "shop" },
      wait_for_human: { session: "shop" },
      extract: { url: "https://example.com", schema: { type: "object", anything: true }, instruction: "x", selector: "main" },
      judge: { capture: SEE_RESULT, rubrics: ["aesthetic", "custom"], custom_criteria: [{ id: "a", label: "A", description: "d" }] },
      compare: { a: { url: "https://example.com", viewport_width: 390, viewport_height: 844 }, b: { capture: SEE_RESULT }, mode: "fast" },
      diagnose: { url: "https://example.com", visual_rubrics: ["dark_pattern"] },
      list_personas: { personas_dir: "/tmp/p" },
      list_scenarios: { scenarios_dir: "/tmp/s" },
      list_capabilities: {},
      calibrate_critic: { fixtures_dir: "/tmp/f" },
      get_last_report: { reports_root: "/tmp/r" },
      doctor: { fix: false, skip_network: true },
      run_tests: { files: ["tests/e2e/login.spec.ts:12"], grep: "login", workers: 2, retries: 1, timeout_ms: 1_800_000, wait: false },
      job_status: { job_id: "j-9f2c4a1be07d", wait_ms: 45_000 },
      job_cancel: { job_id: "j-9f2c4a1be07d" },
    };
    expect(Object.keys(valid).sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
    for (const [name, args] of Object.entries(valid)) {
      expect({ name, problems: problems(name, args) }).toEqual({ name, problems: [] });
    }
  });

  it("names each argument the tools used to drop without a word", () => {
    // Only one side of the viewport.
    expect(problems("see", { url: "u", viewport_width: 600 })).toEqual([
      "`viewport_width` was given without `viewport_height`, so no viewport was applied. Give both.",
    ]);
    // A zero viewport.
    expect(problems("see", { url: "u", viewport_width: 0, viewport_height: 0 })).toEqual([
      "`viewport_width` is 0, so no viewport was applied. Sizes must be positive.",
      "`viewport_height` is 0, so no viewport was applied. Sizes must be positive.",
    ]);
    // A boolean as a string.
    expect(problems("see", { url: "u", full_page: "false" })).toEqual([
      '`full_page` must be a boolean (true or false), not the string "false".',
    ]);
    // A camelCase name.
    expect(problems("see", { url: "u", fullPage: false })).toEqual([
      "`fullPage` is not a parameter of see and was ignored. Did you mean `full_page`?",
    ]);
    // A number as a string.
    expect(problems("see", { url: "u", timeout_ms: "1000" })).toEqual([
      '`timeout_ms` must be a number, not the string "1000".',
    ]);
    // A misspelt wait state.
    expect(problems("see", { url: "u", wait_for: "networkIdle" })).toEqual([
      '`wait_for` "networkIdle" is not one of load, domcontentloaded, networkidle, so it was used as a CSS selector. Did you mean "networkidle"?',
    ]);
    // An engine that is not one of the two.
    expect(problems("act", { url: "u", steps: [], engine: "auto" })).toEqual([
      '`engine` must be one of "playwright", "stagehand", not the string "auto".',
    ]);
    // A misspelt rubric and a custom criterion missing a field.
    expect(
      problems("judge", { url: "u", rubrics: ["aesthetics"], custom_criteria: [{ id: "x", label: "y" }] }),
    ).toEqual([
      '`rubrics[0]` must be one of "aesthetic", "dark_pattern", "custom", not the string "aesthetics".',
      "`custom_criteria[0].description` is required but was not given.",
    ]);
    // A capture missing what judge needs from it.
    expect(problems("judge", { url: "u", capture: { url_final: "u" } })).toEqual([
      "`capture.title` is required but was not given.",
      "`capture.screenshot_path` is required but was not given.",
    ]);
    // Success criteria that are not all strings.
    expect(problems("explore_url", { url: "u", goal: "g", success_criteria: ["ok", 3] })).toEqual([
      "`success_criteria[1]` must be a string, not the number 3.",
    ]);
  });

  it("offers no argument that the tool does not read", () => {
    // audit_url offered `scenario`, a path to a scenario file, and ignored it.
    const read = (file: string) => fs.readFileSync(new URL(`../src/mcp/${file}`, import.meta.url), "utf-8");
    // Code that reads arguments for several tools: a judgement's, an audit's, those that say where see and act work, and what they simulate, and whether a long call may reply before it is done.
    const shared = ["judgement-reply", "caller-audit", "session-call", "simulation", "job-calls"];
    // `args.url`, `const { url } = args` or `urlArg(args)`.
    const reads = (arg: string): RegExp => new RegExp(`\\bargs\\.${arg}\\b|\\{[^{}]*\\b${arg}\\b[^{}]*\\} = args\\b|\\b${arg}Arg\\(args\\)`);
    for (const tool of ALL_TOOLS) {
      const file = { wait_for_human: "handoff", job_status: "job", job_cancel: "job" }[tool.name] ?? tool.name.replaceAll("_", "-");
      const own = read(`tools/${file}.ts`);
      const source = own + shared.filter((file) => own.includes(`${file}.js`)).map((file) => read(`${file}.ts`)).join("");
      const offered = Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>);
      expect({ [tool.name]: offered.filter((arg) => !reads(arg).test(source)) }).toEqual({ [tool.name]: [] });
    }
  });

  it("says that audit_url ignores the scenario argument it no longer has", () => {
    expect(problems("audit_url", { url: "https://example.com", scenario: "scenarios/smoke.yaml" })).toEqual([
      "`scenario` is not a parameter of audit_url and was ignored.",
    ]);
  });

  it("checks what clients are shown in fewer words as well", () => {
    const shown = toMcpTool(real("compare")).inputSchema.properties as Record<string, unknown>;
    expect(shown.b).toEqual({ type: "object", description: "The other page, as `a`." });
    expect(problems("compare", { a: { url: "u" }, b: { url: "u", fullpage: true }, rubrics: ["custom"], custom_criteria: [{ id: "x", label: "X" }] })).toEqual([
      expect.stringContaining("b.fullpage"),
      expect.stringMatching(/custom_criteria.*description/),
    ]);
  });

  it("looks inside act's steps and compare's sides", () => {
    expect(
      problems("act", {
        url: "u",
        steps: [{ type: "goto", url: "u", wait_for: "Load" }, { type: "navigate" }, { type: "click", selectr: "#a" }],
      }),
    ).toEqual([
      '`steps[1].type` must be one of "goto", "click", "fill", "fill_secret", "press", "hover", "select", "upload", "drag", "tab", "back", "offline", "wait", "wait_for", "scroll", "screenshot", "act", "note", not the string "navigate".',
      "`steps[2].selectr` is not a field of `steps[2]` and was ignored. Did you mean `selector`?",
      '`steps[0].wait_for` "Load" is not one of load, domcontentloaded, networkidle, so it was used as a CSS selector. Did you mean "load"?',
    ]);
    expect(problems("compare", { a: { url: "u", viewport_height: 844, fullpage: true }, b: { url: "u" } })).toEqual([
      "`a.fullpage` is not a field of `a` and was ignored.",
      "`a.viewport_height` was given without `a.viewport_width`, so no viewport was applied. Give both.",
    ]);
  });

  it("checks wait_for only where the tool reads it", () => {
    // act reads a step's wait_for only on goto steps; on a click step it is named as unused.
    expect(problems("act", { url: "u", steps: [{ type: "click", selector: "#a", wait_for: "ready" }] })).toEqual([
      "`steps[0].wait_for` is not used by a `click` step and was ignored.",
    ]);
    expect(problems("act", { url: "u", steps: [{ type: "goto", url: "u", wait_for: "ready" }] })).toEqual([
      '`steps[0].wait_for` "ready" is not one of load, domcontentloaded, networkidle, so it was used as a CSS selector for <ready> elements, which ordinary pages do not have.',
    ]);
  });

  it("checks a top-level wait_for even next to a stray type argument", () => {
    const got = problems("see", { url: "u", type: "page", wait_for: "networkIdle" });
    expect(got).toContain(
      '`wait_for` "networkIdle" is not one of load, domcontentloaded, networkidle, so it was used as a CSS selector. Did you mean "networkidle"?',
    );
    expect(got.some((p) => p.startsWith("`type` is not a parameter of see"))).toBe(true);
  });

  it("knows SVG, MathML and less common HTML element names", () => {
    const names = ["filter", "mask", "desc", "marker", "pattern", "rb", "rtc", "clipPath", "linearGradient", "feGaussianBlur", "stop", "mi", "mrow", "big", "tt", "param", "dir"];
    for (const sel of names) {
      expect({ sel, problems: problems("see", { url: "u", wait_for: sel }) }).toEqual({ sel, problems: [] });
    }
  });

  it("leaves real selectors and real element names alone", () => {
    for (const sel of ["main", "footer", "H1", "#app.ready", ".done", "[data-ready]", "div > a", "my-widget"]) {
      expect({ sel, problems: problems("see", { url: "u", wait_for: sel }) }).toEqual({ sel, problems: [] });
    }
    expect(problems("see", { url: "u", wait_for: "" })).toEqual(["`wait_for` is empty and was ignored."]);
    expect(problems("see", { url: "u", wait_for: "network-idle" })).toEqual([
      '`wait_for` "network-idle" is not one of load, domcontentloaded, networkidle, so it was used as a CSS selector. Did you mean "networkidle"?',
    ]);
  });

  it("accepts a whole earlier result as capture", () => {
    expect(problems("judge", { capture: SEE_RESULT })).toEqual([]);
    expect(problems("compare", { a: { capture: SEE_RESULT }, b: { capture: SEE_RESULT } })).toEqual([]);
  });

  it("reports a negative viewport but does not claim it was dropped", () => {
    expect(problems("see", { url: "u", viewport_width: -5, viewport_height: 800 })).toEqual([
      "`viewport_width` must be a positive number, not -5.",
    ]);
  });

  it("changes neither the arguments nor the schema", () => {
    const args = { url: "u", fullPage: false, full_page: "false", steps: [{ type: "x" }], viewport_width: 0 };
    const before = structuredClone(args);
    const schemas = ALL_TOOLS.map((t) => JSON.stringify(t.inputSchema));
    for (const tool of ALL_TOOLS) argProblems(tool, args);
    expect(args).toEqual(before);
    expect(ALL_TOOLS.map((t) => JSON.stringify(t.inputSchema))).toEqual(schemas);
  });

  it("never throws: a schema Ajv cannot compile is simply not checked", () => {
    const broken = { name: "broken", inputSchema: { type: "object", properties: { x: { type: "nonsense" } } } };
    expect(argProblems(broken, { x: 1, y: 2 })).toEqual([]);
  });

  it("lists at most ten problems and counts the rest", () => {
    const args: Record<string, unknown> = { url: "u" };
    for (let i = 0; i < 13; i++) args[`extra${i}`] = i;
    const text = argNotice("see", problems("see", args))!;
    expect(text.split("\n")).toHaveLength(12);
    expect(text.endsWith("- and 3 more.")).toBe(true);
  });
});

// ── Through the MCP SDK ────────────────────────────────────────────────

function probe(
  handler: ToolDefinition<ToolContent>["handler"],
  strictArgs?: boolean,
): ToolDefinition<ToolContent> {
  return {
    name: "probe",
    description: "probe",
    inputSchema: seeTool.inputSchema,
    kind: "meta",
    cacheable: false,
    costEstimateUsd: { typical: 0, min: 0, max: 0, unit: "per_call" },
    sideEffects: [],
    requires: { apiKeys: [], browser: false },
    ...(strictArgs ? { strictArgs } : {}),
    handler,
  };
}

async function call(
  tool: ToolDefinition<ToolContent>,
  args: Record<string, unknown>,
): Promise<{ content: { type: string; text?: string }[]; isError?: boolean }> {
  const registry = new ToolRegistry<ToolContent>();
  registry.register(tool);
  const server = new Server({ name: "pixelcheck-test", version: "0.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(
    CallToolRequestSchema,
    makeCallToolHandler(
      registry,
      () => server.getClientVersion(),
      () => "DATA NOTICE",
      () => "VERSION NOTICE",
    ),
  );
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    return (await client.callTool({ name: tool.name, arguments: args })) as {
      content: { type: string; text?: string }[];
      isError?: boolean;
    };
  } finally {
    await client.close();
    await server.close();
  }
}

const BAD = { url: "https://example.com", fullPage: false, full_page: "false", viewport_width: 600 };
const BAD_LIST = argProblems({ name: "probe", inputSchema: seeTool.inputSchema }, BAD);

describe("tools/call: the argument check", () => {
  it("lists the problems after the tool's blocks and before the server's notices", async () => {
    const received: Record<string, unknown>[] = [];
    const reply = await call(
      probe(async (args) => {
        received.push(args);
        return { content: [{ type: "text", text: "TOOL" }] };
      }),
      BAD,
    );
    expect(BAD_LIST).toHaveLength(3);
    expect(reply.content.map((b) => b.text)).toEqual([
      "TOOL",
      argNotice("probe", BAD_LIST),
      "DATA NOTICE",
      "VERSION NOTICE",
    ]);
    expect(reply.isError).toBeFalsy();
    // The tool got the arguments exactly as sent: nothing was corrected.
    expect(received).toEqual([BAD]);
  });

  it("adds nothing when the arguments are fine", async () => {
    const reply = await call(
      probe(async () => ({ content: [{ type: "text", text: "TOOL" }] })),
      { url: "https://example.com", full_page: false },
    );
    expect(reply.content.map((b) => b.text)).toEqual(["TOOL", "DATA NOTICE", "VERSION NOTICE"]);
  });

  it("lists the problems on a failed call too, without saying that it ran", async () => {
    const reply = await call(
      probe(async () => {
        throw new Error("page did not load");
      }),
      BAD,
    );
    expect(reply.isError).toBe(true);
    expect(reply.content[1]!.text).toBe(
      "Argument check: these arguments do not match the input schema of probe.\n" +
        "- `fullPage` is not a parameter of probe. Did you mean `full_page`?\n" +
        '- `full_page` must be a boolean (true or false), not the string "false".',
    );
  });

  it("refuses a strict tool with bad arguments without running it", async () => {
    let ran = false;
    const reply = await call(
      probe(async () => {
        ran = true;
        return { content: [{ type: "text", text: "TOOL" }] };
      }, true),
      BAD,
    );
    expect(ran).toBe(false);
    expect(reply.isError).toBe(true);
    // Only the schema errors, and nothing "was ignored": the tool did not
    // run. The viewport rule describes the original tools, not this one.
    expect(reply.content.map((b) => b.text)).toEqual([
      "probe was not run: its arguments do not match its input schema. Fix them and call again.\n" +
        "- `fullPage` is not a parameter of probe. Did you mean `full_page`?\n" +
        '- `full_page` must be a boolean (true or false), not the string "false".',
      "DATA NOTICE",
      "VERSION NOTICE",
    ]);
  });

  it("says of a refused call neither that it ran nor twice what is wrong", async () => {
    let ran = false;
    const refused = async (args: Record<string, unknown>): Promise<(string | undefined)[]> => {
      const { inputSchema } = judgeTool;
      const tool = { ...probe(async () => ((ran = true), { content: [{ type: "text", text: "TOOL" }] })), inputSchema };
      return (await call(tool, { url: "https://example.com", viewport_width: 100, viewport_height: 100, ...args })).content.map((b) => b.text);
    };
    for (const given of [{ mocks: [{ url: "**/x", status: 500 }] }, { offline: true }, { browser: "firefox" }]) {
      const blocks = await refused(given);
      expect(blocks).toEqual([expect.stringMatching(/^probe was not run: it does not take `\w+`/), "DATA NOTICE", "VERSION NOTICE"]);
    }
    const [, more] = await refused({ mocks: [], fullPage: true });
    expect(more).toBe("Argument check: these arguments do not match the input schema of probe.\n- `fullPage` is not a parameter of probe. Did you mean `full_page`?");
    expect(ran).toBe(false);
  });

  it("gives the accepted values when the tool only says that one is wrong", () => {
    const steps = [{ type: "evaluate" }];
    expect(unmatchedNotice(actTool, { url: "https://example.com", steps }, "act failed: steps[0].type unknown: evaluate")).toMatch(/^Argument check: these arguments .*\n- `steps\[0\]\.type` must be one of "goto", /);
    expect(unmatchedNotice(actTool, { url: "https://example.com", steps: [] }, "")).toBeNull();
  });

  it("runs a strict tool whose arguments are fine", async () => {
    const reply = await call(
      probe(async () => ({ content: [{ type: "text", text: "TOOL" }] }), true),
      { url: "https://example.com" },
    );
    expect(reply.isError).toBeFalsy();
    expect(reply.content[0]!.text).toBe("TOOL");
  });
});
