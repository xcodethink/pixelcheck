/**
 * The reviews the calling AI does itself, over stdio against a real
 * browser: both calls of judge, compare, diagnose and extract, and see with
 * a goal. The model's API is a server here that counts what reaches it, so
 * "no model was called" is measured, and a last test shows the count would
 * have moved.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");

const LONG = Array.from({ length: 1500 }, (_, i) => `<li>Changelog entry number ${i} of many</li>`).join("");
const PAGES: Record<string, string> = {
  "/pricing": `<!doctype html><title>Pricing</title><h1>Plans</h1>
<section id="plans"><h2>Basic</h2><p>9 dollars</p><a href="/buy?plan=basic">Buy Basic</a>
<h2>Pro</h2><p>29 dollars</p><a href="/buy?plan=pro">Buy Pro</a></section>
<footer>Legal text</footer><p style="display:none">Hidden price 1</p>`,
  "/other": `<!doctype html><title>Other design</title><h1 style="font-size:60px">Plans</h1><p>Basic, Pro</p>`,
  "/long": `<!doctype html><title>Changelog</title><ul style="columns:12;font-size:9px">${LONG}</ul><p>The very last line</p>`,
};

interface Block { type: string; text?: string; data?: string; mimeType?: string }
interface Reply { isError?: boolean; content: Block[] }
type Json = Record<string, any>;

let site: http.Server;
let model: http.Server;
let base: string;
let workspace: string;
let client: Client;
let modelRequests: string[];

const listen = async (server: http.Server): Promise<string> => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  if (!fs.existsSync(SERVER_ENTRY)) throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "caller-judged-")));
  site = http.createServer((req, res) => {
    const page = PAGES[req.url ?? ""];
    res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" }).end(page ?? "");
  });
  modelRequests = [];
  model = http.createServer((req, res) => {
    modelRequests.push(req.url ?? "");
    const error = { type: "error", error: { type: "invalid_request_error", message: "not a model" } };
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify(error));
  });
  base = await listen(site);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PIXELCHECK_HOME: path.join(workspace, "home"),
    // With a key the default is the model, so every call here that reaches
    // none does so because the caller was asked to judge.
    ANTHROPIC_API_KEY: "not-a-key",
    ANTHROPIC_BASE_URL: await listen(model),
    PIXELCHECK_JUDGE_BY: "caller",
  };
  delete env.PIXELCHECK_INLINE_IMAGE;
  client = new Client({ name: "caller-judged", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], env, cwd: workspace, stderr: "ignore" }),
  );
}, 60_000);

afterAll(async () => {
  await client?.close().catch(() => {});
  for (const server of [site, model]) await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  modelRequests.length = 0;
});

const call = async (name: string, args: Json): Promise<Reply> => (await client.callTool({ name, arguments: args })) as unknown as Reply;
const json = (reply: Reply): Json => {
  expect(reply.isError, reply.content[0]?.text).toBeFalsy();
  return JSON.parse(reply.content[0]!.text!) as Json;
};
const jpegs = (reply: Reply): Block[] => reply.content.filter((b) => b.type === "image");

/** The first call's request, checked for what every request has. */
async function ask(name: string, args: Json): Promise<{ asked: Json; reply: Reply }> {
  const reply = await call(name, args);
  const asked = json(reply);
  expect(asked).toMatchObject({ status: "awaiting_judgement", kind: name, cost_usd: 0 });
  for (const image of asked.images as Json[]) expect(fs.existsSync(image.path as string)).toBe(true);
  return { asked, reply };
}

const each = (asked: Json, entry: Json): Json[] => (asked.criteria as Json[]).map((c) => ({ criterion_id: c.id, rationale: "Seen.", ...entry }));

describe("reviews by the caller", () => {
  it("judge", async () => {
    const { asked, reply } = await ask("judge", { url: `${base}/pricing` });
    expect(jpegs(reply)).toHaveLength(1);
    const result = json(await call("judge", { judgement_id: asked.judgement_id, answer: { verdicts: each(asked, { score: 6 }) } }));
    expect(result).toMatchObject({ status: "ok", model: "caller", overall_score: 6, cost_usd: 0 });
    expect(modelRequests).toEqual([]);
  }, 60_000);

  it("compare", async () => {
    const { asked, reply } = await ask("compare", { a: { url: `${base}/pricing` }, b: { url: `${base}/other` } });
    expect(jpegs(reply)).toHaveLength(2);
    // The order and the addresses are not given away.
    expect(reply.content.map((b) => b.text ?? "").join("\n")).not.toMatch(/\/pricing|\/other|Other design/);
    const answer = { per_criterion: each(asked, { score_first: 9, score_second: 2 }), overall_winner: "first" };
    const result = json(await call("compare", { judgement_id: asked.judgement_id, answer }));
    expect(result).toMatchObject({ status: "ok", mode: "single_pass", cost_usd: 0 });
    expect(result.overall_winner).toBe(result.first_side);
    expect(result.side_a.url_final).toBe(`${base}/pricing`);
    expect(modelRequests).toEqual([]);
  }, 60_000);

  it("diagnose", async () => {
    const { asked, reply } = await ask("diagnose", { url: `${base}/pricing` });
    expect(jpegs(reply)).toHaveLength(1);
    expect(asked.measurements).toContain("/diagnostics/performance/");
    const evidence = /^(\/diagnostics\/network\/request_count) = /m.exec(asked.measurements as string);
    const finding = {
      severity: "medium",
      dimension: "whitebox",
      title: "One request",
      description: "Only the page itself was loaded.",
      recommendation: "Nothing.",
      evidence_refs: [{ path: evidence![1] }],
    };
    const answer = { executive_summary: "Fine.", visual_verdicts: each(asked, { score: 8 }), findings: [finding] };
    const result = json(await call("diagnose", { judgement_id: asked.judgement_id, answer }));
    expect(result).toMatchObject({ status: "ok", model: "caller", findings: [{ title: "One request" }], cost_usd: 0 });
    expect(result.overall_health_score).toBeGreaterThan(0);
    expect(modelRequests).toEqual([]);
  }, 60_000);

  it("extract, from the visible text of the part the selector names", async () => {
    const schema = {
      type: "object",
      properties: { plans: { type: "array", items: { type: "object", properties: { name: { type: "string" }, price: { type: "number" }, link: { type: "string" } }, required: ["name", "price"] } } },
      required: ["plans"],
    };
    const { asked, reply } = await ask("extract", { url: `${base}/pricing`, schema, selector: "#plans", instruction: "every plan" });
    expect(jpegs(reply)).toHaveLength(0);
    for (const part of ["Basic", "9 dollars", "Pro", "29 dollars", `${base}/buy?plan=pro`]) expect(asked.page_text).toContain(part);
    for (const part of ["Legal text", "Hidden price"]) expect(asked.page_text).not.toContain(part);
    const data = { plans: [{ name: "Basic", price: 9 }, { name: "Pro", price: 29, link: `${base}/buy?plan=pro` }] };
    const refused = await call("extract", { judgement_id: asked.judgement_id, answer: { data: { plans: [{ name: "Basic" }] } } });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("`data.plans[0].price` is required but was not given.");
    expect(json(await call("extract", { judgement_id: asked.judgement_id, answer: { data } }))).toMatchObject({ status: "ok", engine: "caller", data });
    expect(modelRequests).toEqual([]);
  }, 60_000);

  it("extract keeps all of a long page's text in a file, and says when the selector matches nothing", async () => {
    const { asked } = await ask("extract", { url: `${base}/long` });
    expect(asked.page_text).toContain("Changelog entry number 0 of many");
    expect(asked.page_text).not.toContain("The very last line");
    const all = fs.readFileSync(asked.page_text_file as string, "utf8");
    expect(all).toContain("Changelog entry number 1499 of many");
    expect(all).toContain("The very last line");

    const none = JSON.parse((await call("extract", { url: `${base}/long`, selector: "#nowhere" })).content[0]!.text!) as Json;
    expect(none).toMatchObject({ status: "error", error: expect.stringContaining('matches the selector "#nowhere"') });
  }, 60_000);

  it("see gives its goal back with the image", async () => {
    const reply = await call("see", { url: `${base}/pricing`, goal: "Which plan is cheaper?" });
    expect(json(reply)).toMatchObject({ status: "ok", note: null, goal_for_caller: expect.stringContaining("Which plan is cheaper?") });
    expect(jpegs(reply)).toHaveLength(1);
    expect(modelRequests).toEqual([]);
  }, 60_000);

  it("reaches the model's API when a model is asked for, so the counts above mean something", async () => {
    await call("judge", { url: `${base}/pricing`, judge_by: "model" });
    expect(modelRequests).toEqual(["/v1/messages"]);
  }, 60_000);
});
