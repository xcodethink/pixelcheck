/**
 * An audit the calling AI does itself, over stdio against a real browser
 * and with no key: the brief, the walk in its session, the verdict, the
 * report. The model's API is a server here that counts what reaches it.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const SERVER_ENTRY = path.resolve("dist/mcp/server.js");

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Shop</title><h1>Shop</h1><a href="/plans">Plans</a>`,
  "/plans": `<!doctype html><title>Plans</title><h1>Plans</h1><p id="lang"></p><form><input id="mail"><button type="button" onclick="document.querySelector('h1').textContent='Thank you'">Buy</button></form>
<script>document.querySelector("#lang").textContent = navigator.language + " " + Intl.DateTimeFormat().resolvedOptions().timeZone;</script>`,
  "/broken": `<!doctype html><title>Broken</title><body style="margin:0"><h1>Broken</h1><div style="width:924px">A wide table</div><script>throw new Error("cart is not ready")</script>`,
};

interface Block { type: string; text?: string }
interface Reply { isError?: boolean; content: Block[] }
type Json = Record<string, any>;

let site: http.Server;
let model: http.Server;
let base: string;
let workspace: string;
let client: Client;
let env: Record<string, string>;
let modelRequests = 0;

const listen = async (server: http.Server): Promise<string> => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

beforeAll(async () => {
  if (!fs.existsSync(SERVER_ENTRY)) throw new Error(`Missing ${SERVER_ENTRY}. Run \`npm run build\` before this test.`);
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "caller-audit-")));
  site = http.createServer((req, res) => {
    const page = PAGES[req.url ?? ""];
    res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" }).end(page ?? "");
  });
  model = http.createServer((_req, res) => {
    modelRequests++;
    res.writeHead(400, { "content-type": "application/json" }).end("{}");
  });
  base = await listen(site);
  env = {
    ...(process.env as Record<string, string>),
    PIXELCHECK_HOME: path.join(workspace, "home"),
    ANTHROPIC_BASE_URL: await listen(model),
  };
  for (const name of ["ANTHROPIC_API_KEY", "PIXELCHECK_JUDGE_BY", "PIXELCHECK_INLINE_IMAGE"]) delete env[name];
  await startServer();
}, 60_000);

/** A server of its own process, with the folders of the one before. Returns its process id. */
async function startServer(): Promise<number> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER_ENTRY], env, cwd: workspace, stderr: "ignore" });
  client = new Client({ name: "caller-audit", version: "1.0.0" });
  await client.connect(transport);
  return transport.pid!;
}

afterAll(async () => {
  await client?.close().catch(() => {});
  for (const server of [site, model]) await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const call = async (name: string, args: Json): Promise<Reply> => (await client.callTool({ name, arguments: args })) as unknown as Reply;
const textOf = (reply: Reply): string => reply.content.map((b) => b.text ?? "").join("\n");
const json = (reply: Reply): Json => {
  expect(reply.isError, reply.content[0]?.text).toBeFalsy();
  return JSON.parse(reply.content[0]!.text!) as Json;
};
/** A step of the walk: the call went through and was recorded as `id`. */
async function step(id: string, name: "see" | "act", args: Json): Promise<Json> {
  const reply = await call(name, args);
  expect(textOf(reply)).toContain(`audit_step: recorded as ${id}.`);
  return json(reply);
}
const reportsMade = (dir: string): string[] => {
  const root = path.join(workspace, "reports", dir);
  return fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
};
const scoresFor = (brief: Json, score: number): Json[] => (brief.dimensions as Json[]).map((d) => ({ dimension: d.id, score, reason: "Seen on the walk." }));

describe("an audit without a key", () => {
  it("goes from the brief to a report whose issues all have a picture", async () => {
    const brief = json(await call("audit_url", { url: `${base}/`, persona: "jp-japanese-pro-desktop" }));
    expect(brief).toMatchObject({ status: "awaiting_walkthrough", persona: { id: "jp-japanese-pro-desktop" }, sites: [new URL(base).host], cost_usd: 0 });
    const { session, audit_id } = brief as { session: string; audit_id: string };

    await step("s1", "see", { session, url: `${base}/` });
    const plans = await step("s2", "act", {
      session,
      steps: [
        { type: "click", selector: "a" },
        { type: "fill", selector: "#mail", value: "hunter2-secret" },
      ],
    });
    // The session is the persona, though no call says who it is.
    expect(plans.dom.text_excerpt).toContain("ja-JP Asia/Tokyo");
    await step("s3", "see", { session, url: `${base}/broken`, viewport_width: 390, viewport_height: 844 });

    // Asked again, the brief says where the walk stands.
    expect((json(await call("audit_url", { audit_id })).steps as Json[]).map((s) => s.did)).toEqual([
      [`open ${base}/`],
      ["click a", "fill #mail"],
      [`open ${base}/broken`, "window of 390x844", "page 924 px wide in a window of 390 px"],
    ]);

    const issues = [
      { step: "s2", severity: "medium", description: "The form has no label", recommendation: "Add one" },
      { severity: "high", description: "No step given", recommendation: "Name one" },
      { step: "s7", severity: "high", description: "A step that never was", recommendation: "Name one that was" },
    ];
    const refused = await call("audit_url", { audit_id, verdict: { scores: scoresFor(brief, 6), issues } });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("`issues[1].step` is required but was not given.");
    expect(textOf(refused)).toContain('`issues[2].step`: there is no step "s7". The steps with a screenshot are s1, s2, s3.');
    expect(reportsMade("mcp")).toEqual([]);

    const [first, ...others] = scoresFor(brief, 6);
    const scores = [{ dimension: first!.dimension, cannot_tell: true, reason: "Nothing was bought." }, ...others];
    const criteria = [{ id: "page_loads", met: true, reason: "They all opened." }];
    const report = json(await call("audit_url", { audit_id, verdict: { scores, issues: issues.slice(0, 1), criteria } }));
    expect(report).toMatchObject({ judged_by: "caller", overall_score: 6, issues: 1, cost_usd: 0, not_scored: [{ dimension: first!.dimension }] });
    expect(report.warnings).toEqual([expect.stringContaining("scripts of the page failed at s3")]);
    expect(reportsMade("mcp")).toHaveLength(1);

    const run = JSON.parse(fs.readFileSync(report.report_json as string, "utf8")) as Json;
    const [found] = run.results[0].issues as Json[];
    expect(found).toMatchObject({ step_id: "s2", description: "The form has no label" });
    expect(fs.readFileSync(found!.screenshot as string).subarray(1, 4).toString()).toBe("PNG");
    expect(run.results[0].agent_summary.criteria_missed).toEqual(["page_loads"]);
    // What was typed is nowhere in what was written.
    expect(fs.readFileSync(report.report_json as string, "utf8") + fs.readFileSync(report.report_html as string, "utf8")).not.toContain("hunter2-secret");

    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.goto(pathToFileURL(report.report_html as string).href);
      const shown = page.locator(".issue", { hasText: "The form has no label" });
      const image = shown.getByRole("img", { name: "Step s2" });
      await image.scrollIntoViewIfNeeded();
      await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(300);
      expect(await shown.getByRole("link").getAttribute("href")).toBe("steps/s2.png");
      const text = await page.locator("body").innerText();
      expect(text).toContain("Judged by the AI that called PixelCheck; no model key was used.");
      expect(text).toContain("Look through it before you pass it on.");
      expect(text).toContain("Nothing was bought.");
      expect(text).toContain("fill #mail");
    } finally {
      await browser.close();
    }

    // Its browser is closed, a second verdict changes nothing, and it is the latest report.
    expect(textOf(await call("session", { action: "list" }))).not.toContain(session);
    const again = await call("audit_url", { audit_id, verdict: { scores: scoresFor(brief, 1), issues: [] } });
    expect(json(again).report_json).toBe(report.report_json);
    expect(textOf(again)).toContain("the verdict in this call was not used");
    const late = await call("see", { session, url: `${base}/` });
    expect(late.isError).toBe(true);
    expect(textOf(late)).toContain("takes no more steps");
    expect(textOf(await call("get_last_report", {}))).toContain(run.run_id as string);
    expect(modelRequests).toBe(0);
  }, 120_000);

  it("stays the persona it was asked for, on the site it was asked for", async () => {
    const brief = json(await call("audit_url", { url: `${base}/`, persona: "jp-japanese-pro-desktop" }));
    const session = brief.session as string;
    const other = await call("see", { session, url: `${base}/`, persona: "us-english-free-mobile" });
    expect(other.isError).toBe(true);
    expect(textOf(other)).toContain("Leave persona out, or start another audit");
    const elsewhere = await call("see", { session, url: base.replace("127.0.0.1", "localhost") });
    expect(textOf(elsewhere)).toContain("is not one of this session's sites");
    expect(json(await call("audit_url", { audit_id: brief.audit_id })).steps ?? []).not.toContainEqual(expect.objectContaining({ screenshot: true }));
    await call("session", { action: "close", session });
  }, 60_000);

  it("explores a goal, and says which criteria were met", async () => {
    const goal = "Buy a plan as a visitor who has never been here, and get <b>something</b> to show for it";
    const brief = json(
      await call("explore_url", { url: `${base}/plans`, goal, success_criteria: ["The page says thank you", "A receipt is shown"], max_actions: 2 }),
    );
    const { session, audit_id } = brief as { session: string; audit_id: string };
    await step("s1", "see", { session, url: `${base}/plans` });
    const bought = await call("act", { session, steps: [{ type: "click", selector: "button" }] });
    expect(textOf(bought)).toContain("audit_step: recorded as s2. That was the last step");
    expect(json(bought).dom.summary).toContain("Thank you");
    const more = await call("see", { session });
    expect(textOf(more)).toContain("all of its 2 steps");

    const criteria = [
      { id: "c0", met: true, reason: "The heading at s2." },
      { id: "c1", met: false, reason: "None at s2." },
    ];
    const wrongTool = await call("audit_url", { audit_id, verdict: {} });
    expect(textOf(wrongTool)).toContain("came from explore_url");
    const report = json(await call("explore_url", { audit_id, verdict: { scores: scoresFor(brief, 5), issues: [], criteria } }));
    expect(report).toMatchObject({ status: "pass_with_issues", judged_by: "caller", criteria_met: ["c0"], criteria_missed: ["c1"], total_actions: 2, cost_usd: 0 });
    expect(reportsMade("mcp-explore")).toHaveLength(1);
    expect(modelRequests).toBe(0);

    // A person who opens the report reads what was tried, and what came of it.
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ locale: "en-US" });
      await page.goto(pathToFileURL(report.report_html as string).href);
      // A result that did not pass is open from the start.
      await page.locator(".goal").waitFor();
      expect(await page.getByRole("button", { name: /^MCP explore: Buy a plan as a visitor who has never b…/ }).count()).toBe(1);
      expect(await page.locator(".goal").innerText()).toBe(goal);
      expect(await page.locator(".criteria .issue").allInnerTexts()).toEqual([
        expect.stringMatching(/^MET\s*The page says thank you\s+The heading at s2\.$/i),
        expect.stringMatching(/^NOT MET\s*A receipt is shown\s+None at s2\.$/i),
      ]);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it("goes on in a new server when the one before was killed", async () => {
    await client.close();
    const pid = await startServer();
    const brief = json(await call("audit_url", { url: `${base}/`, persona: "jp-japanese-pro-desktop" }));
    const { session, audit_id } = brief as { session: string; audit_id: string };
    await step("s1", "see", { session, url: `${base}/` });
    process.kill(pid, "SIGKILL");
    await client.close().catch(() => {});
    await startServer();
    expect(json(await call("audit_url", { audit_id })).steps).toHaveLength(1);
    await step("s2", "see", { session, url: `${base}/plans` });
    const report = json(await call("audit_url", { audit_id, verdict: { scores: scoresFor(brief, 9), issues: [] } }));
    expect(report.warnings).toEqual([expect.stringMatching(/^Before s2: /)]);
    const run = JSON.parse(fs.readFileSync(report.report_json as string, "utf8")) as Json;
    expect((run.results[0].steps as Json[]).map((s) => s.step_id)).toEqual(["s1", "s2"]);
  }, 90_000);

  it("goes on after its browser was closed, and the report says so", async () => {
    const brief = json(await call("audit_url", { url: `${base}/`, persona: "jp-japanese-pro-desktop" }));
    const { session, audit_id } = brief as { session: string; audit_id: string };
    await step("s1", "see", { session, url: `${base}/` });
    await call("session", { action: "close", session });
    await step("s2", "see", { session, url: `${base}/plans` });
    const report = json(await call("audit_url", { audit_id, verdict: { scores: scoresFor(brief, 9), issues: [] } }));
    expect(report.warnings).toEqual(["Before s2: The session was closed and opened again."]);
  }, 60_000);
});
