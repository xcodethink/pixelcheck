/**
 * What an MCP reply leaves out of a tool's result, and `PIXELCHECK_REPLY=v4`,
 * which leaves nothing out.
 *
 * tests/fixtures/replies-4.0.1.json holds the replies of 4.0.1 to the calls
 * in tests/helpers/library-results.ts: its own tools were given the same
 * results of the library. Only the random token of the fences was replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const lib = vi.hoisted(() => ({
  see: vi.fn(), act: vi.fn(), judge: vi.fn(), compare: vi.fn(), extract: vi.fn(), diagnose: vi.fn(), runAudit: vi.fn(),
}));
vi.mock("../src/core/primitives/see.js", async (original) => ({ ...(await original<object>()), see: lib.see }));
vi.mock("../src/core/primitives/act.js", async (original) => ({ ...(await original<object>()), act: lib.act }));
vi.mock("../src/core/primitives/judge.js", async (original) => ({ ...(await original<object>()), judge: lib.judge }));
vi.mock("../src/core/primitives/compare.js", async (original) => ({ ...(await original<object>()), compare: lib.compare }));
vi.mock("../src/core/primitives/extract.js", async (original) => ({ ...(await original<object>()), extract: lib.extract }));
vi.mock("../src/core/primitives/diagnose.js", async (original) => ({ ...(await original<object>()), diagnose: lib.diagnose }));
vi.mock("../src/core/runner.js", () => ({ runAudit: lib.runAudit }));
vi.mock("../src/core/reporter.js", () => ({ writeJsonReport: () => "/work/reports/run/audit.json" }));
vi.mock("../src/core/reporter-spa.js", () => ({ writeSpaReport: () => "/work/reports/run/audit-explorer.html" }));
vi.mock("../src/mcp/history-save.js", () => ({ saveMcpAuditToHistory: vi.fn(async () => undefined) }));

import { DEFAULT_PERSONA_ID as ACT_PERSONA } from "../src/core/primitives/act.js";
import { DEFAULT_DIAGNOSE_PERSONA_ID } from "../src/core/primitives/diagnose.js";
import { DEFAULT_PERSONA_ID as EXTRACT_PERSONA } from "../src/core/primitives/extract.js";
import { DEFAULT_JUDGE_PERSONA_ID } from "../src/core/primitives/judge.js";
import { DEFAULT_PERSONA_ID as SEE_PERSONA } from "../src/core/primitives/see.js";
import * as schemas from "../src/core/result-schema.js";
import { diagnosticsMode } from "../src/mcp/diagnostics-brief.js";
import { replySettingProblem, shapeReply } from "../src/mcp/reply-shape.js";
import { ALL_TOOLS } from "../src/mcp/server.js";
import { listCapabilitiesTool } from "../src/mcp/tools/list-capabilities.js";
import { FIXTURE_DIR, libraryCases, type LibraryCase } from "./helpers/library-results.js";
import { textOf } from "./helpers/reply-text.js";

type Json = Record<string, any>;
interface Recorded { isError?: boolean; result: Json; notices: string[] }

const RELEASED = JSON.parse(fs.readFileSync(new URL("./fixtures/replies-4.0.1.json", import.meta.url), "utf8")) as Record<string, Recorded>;
const NAMES = Object.keys(libraryCases());

let dir: string;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "reply-shape-"));
  for (const name of ["PIXELCHECK_REPLY", "PIXELCHECK_DIAGNOSTICS"]) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The reply to `call`, whose work the library has done. */
async function replyTo({ tool, args, result }: LibraryCase): Promise<Recorded> {
  const work = tool === "audit_url" || tool === "explore_url" ? lib.runAudit : lib[tool];
  work.mockResolvedValueOnce(structuredClone(result));
  const reply = await ALL_TOOLS.find((t) => t.name === tool)!.handler(args);
  const [text, ...notices] = reply.content.map(textOf);
  return {
    ...(reply.isError ? { isError: true } : {}),
    result: JSON.parse(text!.replace(/(<<<(?:UNTRUSTED|END):)[0-9a-f]{8}/g, "$1TOKEN")) as Json,
    notices,
  };
}

const replyOf = (name: string): Promise<Recorded> => replyTo(libraryCases(dir)[name]!);

/** Every object in `value`, at any depth. */
function* objects(value: unknown): Generator<Json> {
  if (value === null || typeof value !== "object") return;
  if (!Array.isArray(value)) yield value as Json;
  for (const v of Object.values(value)) yield* objects(v);
}

describe("PIXELCHECK_REPLY=v4", () => {
  it("covers every reply that was recorded", () => {
    expect(Object.keys(RELEASED).sort()).toEqual([...NAMES].sort());
  });

  it.each(NAMES)("replies as 4.0.1 did: %s", async (name) => {
    process.env.PIXELCHECK_REPLY = "v4";
    const { result, ...rest } = RELEASED[name]!;
    // An audit's reply is made by the tool, so it has the version of this release.
    const version = /audit|explore/.test(name) ? { schema_version: schemas.RESULT_SCHEMA_VERSION } : {};
    expect(await replyTo(libraryCases(FIXTURE_DIR)[name]!)).toEqual({ ...rest, result: { ...result, ...version } });
  });

  it("leaves the call's own diagnostics argument to win", () => {
    process.env.PIXELCHECK_REPLY = " V4 ";
    expect(diagnosticsMode(undefined)).toBe("full");
    expect(diagnosticsMode("summary")).toBe("summary");
  });

  it("fills in every row of the environment variables, as 4.0.1 did", async () => {
    const env = async (): Promise<Json[]> => (JSON.parse(textOf((await listCapabilitiesTool.handler({})).content[0])) as Json).env;
    const usual = await env();
    for (const row of usual) expect(row).not.toHaveProperty("required");
    process.env.PIXELCHECK_REPLY = "v4";
    expect(await env()).toEqual(usual.map((row) => ({ default: "", ...row, required: false })));
    expect(usual.filter((row) => row.default === undefined).length).toBeGreaterThan(0);
  });

  it("is the only value: any other one is said, and changes nothing", async () => {
    expect(replySettingProblem()).toBeNull();
    for (const fine of ["", "v4"]) {
      process.env.PIXELCHECK_REPLY = fine;
      expect(replySettingProblem()).toBeNull();
    }
    process.env.PIXELCHECK_REPLY = `v3${"x".repeat(200)}`;
    const problem = replySettingProblem()!;
    delete process.env.PIXELCHECK_REPLY;
    expect(problem).toMatch(/^PIXELCHECK_REPLY is "v3x+…", /);
    expect(problem).toContain("v4");
    expect(problem.length).toBeLessThan(200);
    const usual = await replyOf("see");
    process.env.PIXELCHECK_REPLY = "v3";
    expect(await replyOf("see")).toEqual(usual);
  });
});

describe("an ordinary reply", () => {
  it.each(NAMES)("has no format version, folder, load time or details of a picture: %s", async (name) => {
    const { result } = await replyOf(name);
    for (const o of objects(result)) {
      for (const gone of ["schema_version", "artifacts_dir", "loaded_at", "started_at", "finished_at", "sha256", "bytes"]) {
        expect(o).not.toHaveProperty(gone);
      }
    }
  });

  it.each(NAMES.filter((name) => !/audit|explore/.test(name)))("fits its schema: %s", async (name) => {
    const { tool } = libraryCases(dir)[name]!;
    const { resultSchema } = ALL_TOOLS.find((t) => t.name === tool)!;
    const schema = (schemas as unknown as Record<string, { safeParse(v: unknown): { error?: unknown } }>)[`${resultSchema}Schema`]!;
    const { result } = await replyOf(name);
    expect(schema.safeParse(result).error).toBeUndefined();
  });

  it("gives the address of the call only when the page is at another one", async () => {
    expect((await replyOf("see")).result).toMatchObject({ url_input: "http://shop.example/", url_final: "https://shop.example/dashboard" });
    const plain = (await replyOf("see_as_a_persona")).result;
    expect(plain).not.toHaveProperty("url_input");
    expect(plain.url_final).toBe("https://shop.example/dashboard");
    // The same address, written as the browser writes it.
    const shaped = (url_input: string, url_final: string): Json => shapeReply("SeeResult", { url_input, url_final }) as Json;
    expect(shaped("https://shop.example", "https://shop.example/")).not.toHaveProperty("url_input");
    expect(shaped("https://shop.example/?token=abc123def", "https://shop.example/?token=[redacted]")).not.toHaveProperty("url_input");
    expect(shaped("https://shop.example/#a", "https://shop.example/")).toHaveProperty("url_input");
    // A capture handed over without the address that was asked for.
    expect(shaped("", "https://shop.example/")).not.toHaveProperty("url_input");
  });

  it("does not hand on a token the page put in its address, in either form of the reply", () => {
    const given = "https://shop.example/login?next=cart";
    const landed = "https://shop.example/callback?access_token=hunter2&code=hunter3&next=cart";
    const masked = "https://shop.example/callback?access_token=[redacted]&code=[redacted]&next=cart";
    const compared = {
      url_input: "",
      side_a: { url_input: given, url_final: landed, judge: { url_input: given, url_final: landed, summary: "" } },
      side_b: { url_input: landed, url_final: landed, judge: null },
    };
    for (const form of [undefined, "v4"]) {
      if (form) process.env.PIXELCHECK_REPLY = form;
      for (const name of ["SeeResult", "ActResult", "ExtractResult", "JudgeResult", "DiagnoseResult"]) {
        expect(shapeReply(name, { url_input: given, url_final: landed })).toEqual({ url_input: given, url_final: masked });
        // What the call gave itself stays, so the address still opens the page.
        expect(shapeReply(name, { url_input: landed, url_final: landed })).toMatchObject({ url_final: landed });
      }
      const { side_a, side_b } = shapeReply("CompareResult", compared) as Json;
      expect(side_a.url_final).toBe(masked);
      expect(JSON.stringify(side_a)).not.toContain("hunter");
      expect(side_b.url_final).toBe(landed);
      // An address in the data an extraction found is what was asked for.
      const found = { url_input: given, url_final: given, data: { url_final: landed } };
      expect((shapeReply("ExtractResult", found) as Json).data).toEqual({ url_final: landed });
    }
    expect(compared.side_a.url_final).toBe(landed);
  });

  it("names a persona only when one was used", async () => {
    expect((await replyOf("see_as_a_persona")).result.persona_id).toBe("jp-japanese-pro-desktop");
    for (const id of [SEE_PERSONA, ACT_PERSONA, EXTRACT_PERSONA, DEFAULT_JUDGE_PERSONA_ID, DEFAULT_DIAGNOSE_PERSONA_ID]) {
      expect(shapeReply("SeeResult", { persona_id: id })).not.toHaveProperty("persona_id");
    }
  });

  it("names the file of every picture, and nothing else of it", async () => {
    const { result } = await replyOf("act");
    expect(result.screenshot).toEqual({ path: `${dir}/screenshot.png` });
    expect(result.layout.viewport_screenshot).toEqual({ path: `${dir}/viewport.png` });
    expect(result.steps[2].screenshot).toEqual({ path: `${dir}/step-2.png` });
  });

  it("gives the headings once, in the summary", async () => {
    const { dom } = (await replyOf("see")).result;
    expect(dom).not.toHaveProperty("headings");
    expect(dom.summary).toContain("[Headings]\nh1: Dashboard\nh2: Revenue\nh2: Orders\n");
    // Not a repeat: then both stay.
    const kept = shapeReply("SeeResult", { dom: { headings: ["h1: A", "h2: B"], summary: "[Headings]\nh1: A" } });
    expect(kept.dom.headings).toEqual(["h1: A", "h2: B"]);
  });

  it("gives what a step cost only when a step cost something", async () => {
    expect((await replyOf("act")).result.steps.map((s: Json) => s.cost_usd)).toEqual([0, 0, 0, 0.004, 0.005]);
    const failed = (await replyOf("act_failed")).result;
    expect(failed.cost_usd).toBe(0);
    for (const step of failed.steps) expect(step).not.toHaveProperty("cost_usd");
  });

  it("does not send an extract call its own schema back", async () => {
    const { result } = await replyOf("extract");
    for (const echo of ["schema_used", "instruction_used", "selector_used"]) expect(result).not.toHaveProperty(echo);
    expect(result.data).toEqual({ revenue: "$48,210", orders: 1204 });
  });

  it("gives a judge's scores and findings once", async () => {
    const { result } = await replyOf("judge");
    expect(result).not.toHaveProperty("diagnostics");
    expect(result.verdicts).toHaveLength(2);
    expect(result.findings).toHaveLength(1);
    expect(result.criteria).toHaveLength(2);
  });

  it("says of each side of a comparison only what the reply has not said", async () => {
    const { result } = await replyOf("compare");
    for (const name of ["a", "b"]) {
      const { judge, ...side } = result[`side_${name}`];
      expect(side).toEqual({
        url_input: "http://shop.example/",
        url_final: "https://shop.example/dashboard",
        title: expect.stringContaining("Dashboard - Demo App"),
        screenshot: { path: `${dir}/${name}/screenshot.png` },
      });
      expect(Object.keys(judge)).toEqual(["status", "verdicts", "findings", "overall_score", "summary", "dom", "console", "cost_usd", "duration_ms"]);
    }
    expect(result.criteria).toHaveLength(2);
    expect(result.model).toBe("claude-sonnet-4-6");
  });

  it("keeps what a side was judged by when that is not what the comparison was", () => {
    const page = { url_final: "https://a.example/", title: "A", screenshot: null };
    const shaped = shapeReply("CompareResult", {
      criteria: [{ id: "contrast" }], model: "one", side_a: { ...page, judge: { ...page, title: "Another", criteria: [{ id: "spacing" }], model: "two" } }, side_b: page,
    });
    expect(shaped.side_a.judge).toEqual({ title: "Another", criteria: [{ id: "spacing" }], model: "two" });
  });

  it("gives diagnose's findings without an index of them", async () => {
    const { result } = await replyOf("diagnose");
    expect(result).not.toHaveProperty("findings_by_dimension");
    expect(result.findings[0]).toMatchObject({ id: "orders-500", dimension: "whitebox" });
  });

  it.each(NAMES)("loses no error, warning, notice or finding: %s", async (name) => {
    const now = await replyOf(name);
    const before = RELEASED[name]!;
    expect(now.isError).toBe(before.isError);
    expect(now.notices).toEqual(before.notices);
    for (const key of ["error", "warnings", "status", "may_still_be_loading", "note", "summary", "executive_summary", "verdicts", "findings", "per_criterion", "console", "cache", "cost_usd"]) {
      expect(now.result[key], key).toEqual(before.result[key]);
    }
    if (before.result.steps) {
      expect(now.result.steps.map((s: Json) => [s.index, s.type, s.status, s.error, s.note, s.output])).toEqual(
        before.result.steps.map((s: Json) => [s.index, s.type, s.status, s.error, s.note, s.output]),
      );
    }
  });

  it("keeps the folder that the files of a test run are named from, and a job's times", () => {
    const run = { schema_version: "3.0.0", artifacts_dir: "test-results/run/artifacts", failures: [{ trace: "a/trace.zip" }] };
    expect(shapeReply("RunTestsResult", run)).toEqual({ artifacts_dir: run.artifacts_dir, failures: run.failures });
    const job = { schema_version: "3.0.0", job_id: "x", started_at: "2026-12-26T10:00:00.000Z" };
    expect(shapeReply("JobResult", job)).toEqual({ job_id: "x", started_at: job.started_at });
  });

  it("leaves the library's result as it was", () => {
    const { result } = libraryCases(dir).compare!;
    const copy = structuredClone(result);
    shapeReply("CompareResult", result);
    expect(result).toEqual(copy);
  });

  it("passes a list and plain text through", () => {
    const list = [{ schema_version: "1" }];
    expect(shapeReply("ListPersonasResult", list)).toBe(list);
    expect(shapeReply("Anything", "text")).toBe("text");
  });
});
