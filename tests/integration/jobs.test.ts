/**
 * Long calls that go on as jobs, over real MCP connections: the project's
 * tests with the real Playwright, an audit and a diagnosis in real Chromium
 * with a stand-in model server, servers that are killed, stopped and started
 * again, and two at the same time.
 *
 * `npm run build` first. The first reply comes after a second instead of 45,
 * which is the only thing that differs from the server users run. macOS and
 * Linux only where processes are counted.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { DiagnoseResultSchema, JobResultSchema, RunTestsResultSchema, type JobResult } from "../../src/core/result-schema.js";
import { processesUnder, running } from "../helpers/processes.js";
import { waitUntil } from "../helpers/real-server.js";
import { writeFile } from "../test-runner/fake-project.js";

const SERVER = path.resolve("dist/mcp/server.js");
const POSIX = process.platform !== "win32";
const FIRST_REPLY_MS = 1_000;

let work: string;
let project: string;
let site: http.Server;
let siteUrl: string;
let model: ModelStandIn;
const servers: McpServer[] = [];
/** Processes the servers started: whatever a failed test left is ended after it. */
const started = new Set<number>();

/** Answers each request to the model as the test says, or holds it open; counts them. */
interface ModelStandIn {
  url: string;
  requests: number;
  dropped: number;
  /** The text of the answer to request `n`, from 1; null holds it. */
  answer: (n: number) => string | null;
  close: () => Promise<void>;
}

/** What a request to the stand-in costs: 1,000 tokens in, 100 out. */
const USAGE = { input_tokens: 1_000, output_tokens: 100 };

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function close(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function startModel(): Promise<ModelStandIn> {
  const standIn: ModelStandIn = { url: "", requests: 0, dropped: 0, answer: () => null, close: () => close(server) };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const text = standIn.answer(++standIn.requests);
      if (text === null) {
        res.on("close", () => standIn.dropped++);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      const { model } = JSON.parse(body) as { model: string };
      res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model, content: [{ type: "text", text }], stop_reason: "end_turn", usage: USAGE }));
    });
  });
  standIn.url = await listen(server);
  return standIn;
}

interface JobReply {
  job: JobResult;
  /** The reply of the call itself, once there is one. */
  rest: string[];
  isError: boolean;
}

class McpServer {
  private constructor(
    private readonly client: Client,
    readonly pid: number,
  ) {}

  static async start(firstReplyMs = FIRST_REPLY_MS): Promise<McpServer> {
    const script = `import { runMcpServer } from ${JSON.stringify(pathToFileURL(SERVER).href)}; await runMcpServer({ firstReplyMs: ${firstReplyMs} });`;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--input-type=module", "-e", script],
      cwd: project,
      env: {
        ...(process.env as Record<string, string>),
        PIXELCHECK_HOME: path.join(work, "home"),
        PIXELCHECK_ALLOW_PRIVATE: "1",
        ANTHROPIC_API_KEY: "sk-ant-test-not-a-real-key",
        ANTHROPIC_BASE_URL: model.url,
      },
      stderr: "ignore",
    });
    const client = new Client({ name: "jobs", version: "1.0.0" });
    await client.connect(transport);
    const server = new McpServer(client, transport.pid!);
    servers.push(server);
    return server;
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<{ texts: string[]; isError: boolean }> {
    const reply = (await this.client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 })) as { content: Array<{ text: string }>; isError?: boolean };
    return { texts: reply.content.map((c) => c.text), isError: reply.isError === true };
  }

  async job(name: string, args: Record<string, unknown> = {}): Promise<JobReply> {
    const { texts, isError } = await this.call(name, args);
    return { job: JobResultSchema.parse(JSON.parse(texts[0]!)), rest: texts.slice(1), isError };
  }

  /** Ask for the job until `ready`, and return what it said then. */
  async jobWhen(job_id: string, ready: (job: JobResult) => boolean, what: string): Promise<JobResult> {
    const until = Date.now() + 60_000;
    for (;;) {
      const { job } = await this.job("job_status", { job_id });
      if (ready(job)) return job;
      if (Date.now() > until) throw new Error(`${what}: not within 60 s; last ${JSON.stringify(job)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** What it has started: browsers, and the processes of a test run. */
  children(): number[] {
    if (!POSIX) return [];
    const pids = processesUnder(this.pid).filter((pid) => pid !== this.pid && running([pid]).length > 0);
    for (const pid of pids) started.add(pid);
    return pids;
  }

  kill(signal: NodeJS.Signals): void {
    process.kill(this.pid, signal);
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined);
  }
}

/** What today's calls cost, by the ledger every process adds to. */
function spentToday(): number {
  const { days } = JSON.parse(fs.readFileSync(path.join(work, "home", "cost-ledger.json"), "utf8")) as { days: Record<string, { usd: number }> };
  return Object.values(days).reduce((sum, day) => sum + day.usd, 0);
}

beforeEach(async () => {
  if (!fs.existsSync(SERVER)) throw new Error(`Missing ${SERVER}. Run \`npm run build\` first.`);
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-")));
  project = path.join(work, "project");
  writeFile(project, "package.json", "{}");
  site = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end('<!doctype html><title>Shop</title><h1>Shop</h1><p>Tea, 3 euro.</p><button>Buy</button><a href="/cart">Cart</a>');
  });
  siteUrl = await listen(site);
  model = await startModel();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  if (POSIX && started.size > 0) for (const pid of running([...started])) process.kill(pid, "SIGKILL");
  started.clear();
  await model.close();
  await close(site);
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Two quick tests that pass, one that fails, and one that ends when the test lets it. */
function writeTests(): { letGo: () => void } {
  writeFile(
    project,
    "tests/e2e/shop.spec.ts",
    `import { test, expect } from "@playwright/test";
import * as fs from "node:fs";
test("opens", async ({ page }) => { await page.goto("${siteUrl}"); await expect(page.getByRole("heading")).toHaveText("Shop"); });
test("has tea", async ({ page }) => { await page.goto("${siteUrl}"); await expect(page.getByText("Tea")).toBeVisible(); });
test("has coffee", async ({ page }) => { await page.goto("${siteUrl}"); await expect(page.getByText("Coffee")).toBeVisible({ timeout: 200 }); });
test("takes long", async ({ page }) => {
  test.setTimeout(0);
  await page.goto("${siteUrl}");
  fs.writeFileSync("opened", "");
  while (!fs.existsSync("go")) await new Promise((r) => setTimeout(r, 50));
});`,
  );
  return { letGo: () => fs.writeFileSync(path.join(project, "go"), "") };
}

describe("run_tests", () => {
  it("as a job: the count goes up test by test, and the end is the same reply as with `wait: true`", async () => {
    const { letGo } = writeTests();
    const server = await McpServer.start();
    const { job, rest } = await server.job("run_tests", { workers: 1 });
    expect(job).toMatchObject({ status: "running", tool: "run_tests" });
    expect(rest).toEqual([]);

    const later = await server.jobWhen(job.job_id, (j) => j.done === 3, "three tests to finish");
    expect(later).toMatchObject({
      status: "running",
      total: 4,
      doing: "running the tests",
      partial: { passed: 2, failed: 1, flaky: 0, skipped: 0, failures: [{ file: "tests/e2e/shop.spec.ts", line: 5, title: "has coffee", error: expect.stringMatching(/^<<<UNTRUSTED:[\s\S]*toBeVisible/) }] },
    });

    letGo();
    const over = await server.job("job_status", { job_id: job.job_id, wait_ms: 45_000 });
    expect(over.job).toMatchObject({ status: "completed", done: 4, total: 4, cost_usd: 0 });
    const result = RunTestsResultSchema.parse(JSON.parse(over.rest[0]!));
    expect(result).toMatchObject({ status: "failed", passed: 3, failed: 1 });
    expect(fs.readdirSync(path.join(project, result.artifacts_dir!)).filter((name) => name.includes("progress"))).toEqual([]);

    // The same call without a job: only the name of the run, its times and the fences differ.
    const comparable = (text: string): string =>
      text.replace(/\d{4}-\d{2}-\d{2}T[\d-]+Z-[0-9a-f]{6}/g, "<run>").replace(/"duration_ms":\d+/g, '"duration_ms":0').replace(/UNTRUSTED:[0-9a-f]{8}/g, "UNTRUSTED:x").replace(/END:[0-9a-f]{8}/g, "END:x");
    const waited = await server.call("run_tests", { workers: 1, wait: true });
    expect(over.rest.map(comparable)).toEqual(waited.texts.map(comparable));
    const inTime = await (await McpServer.start(60_000)).call("run_tests", { workers: 1 });
    expect(inTime.texts.map(comparable)).toEqual(waited.texts.map(comparable));
    // Only the first call left a record.
    expect(fs.readdirSync(path.join(work, "home", "jobs"))).toEqual([job.job_id]);
  }, 120_000);

  it.skipIf(!POSIX)("stopped with job_cancel: nothing of the run is left, and the project is free for the next one", async () => {
    const { letGo } = writeTests();
    const server = await McpServer.start();
    const { job } = await server.job("run_tests", { workers: 1 });
    await server.jobWhen(job.job_id, (j) => j.done === 3, "three tests to finish");
    await waitUntil(20_000, () => fs.existsSync(path.join(project, "opened")), "the last test to open its page");
    const before = server.children();
    // The runner, a worker and a browser of several processes.
    expect(before.length).toBeGreaterThan(3);
    const stopped = await server.job("job_cancel", { job_id: job.job_id });
    expect(running(before)).toEqual([]);
    expect(stopped.job).toMatchObject({ status: "cancelled", done: 3, total: 4, partial: { passed: 2, failed: 1 } });
    letGo();
    const next = await server.call("run_tests", { grep: "opens", wait: true });
    expect(JSON.parse(next.texts[0]!)).toMatchObject({ status: "passed", passed: 1 });
  }, 120_000);

  it("whose server is killed: the next one says it was interrupted, with the tests that had finished", async () => {
    writeTests();
    const first = await McpServer.start();
    const { job } = await first.job("run_tests", { workers: 1 });
    const last = await first.jobWhen(job.job_id, (j) => j.done === 3, "three tests to finish");
    const children = first.children();
    first.kill("SIGKILL");

    const second = await McpServer.start();
    const { job: found, rest } = await second.job("job_status", { job_id: job.job_id });
    expect(found).toMatchObject({ status: "interrupted", done: 3, total: 4, partial: { passed: 2, failed: 1, failures: last.partial!.failures }, updated_at: last.updated_at });
    expect(rest).toEqual([]);
    if (POSIX) await waitUntil(5_000, () => running(children).length === 0, "the tests to end after their server");
  }, 120_000);
});

describe("a job in which a model does the work", () => {
  /** An audit whose first model call was answered and whose second is under way. */
  async function auditAtItsSecondCall(server: McpServer): Promise<{ id: string; asked: number }> {
    model.answer = (n) => (n === 1 ? "{}" : null);
    const { job } = await server.job("audit_url", { url: siteUrl, max_actions: 5 });
    expect(job).toMatchObject({ status: "running", tool: "audit_url" });
    await waitUntil(60_000, () => model.requests >= 2, "the audit to ask the model a second time");
    await server.jobWhen(job.job_id, (j) => j.cost_usd > 0, "the first model call to be counted");
    return { id: job.job_id, asked: model.requests };
  }

  const quiet = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 2_500));

  it("audit_url stopped with job_cancel: the model call is dropped, no other is made, no browser is left, and the cost is what was charged", async () => {
    const server = await McpServer.start();
    const { id, asked } = await auditAtItsSecondCall(server);
    const browsers = server.children();
    if (POSIX) expect(browsers.length).toBeGreaterThan(1);

    const at = performance.now();
    const { job } = await server.job("job_cancel", { job_id: id });
    const took = performance.now() - at;
    if (POSIX) expect(running(browsers)).toEqual([]);
    expect(job.status).toBe("cancelled");
    expect(took).toBeLessThan(5_000);
    expect(model.dropped).toBeGreaterThan(0);
    expect(job.cost_usd).toBeGreaterThan(0);
    expect(job.cost_usd).toBeCloseTo(spentToday(), 8);
    expect(job.partial).toMatchObject({ files: expect.stringContaining(path.join("reports", "mcp")) });

    await quiet();
    expect(model.requests).toBe(asked);
    expect((await server.job("job_status", { job_id: id })).job).toMatchObject({ status: "cancelled", cost_usd: job.cost_usd });
    expect(spentToday()).toBeCloseTo(job.cost_usd, 8);
  }, 120_000);

  it("audit_url whose server is killed: the next one says it was interrupted, and asks the model nothing", async () => {
    const first = await McpServer.start();
    const { id, asked } = await auditAtItsSecondCall(first);
    first.children();
    first.kill("SIGKILL");

    const second = await McpServer.start();
    const { job, rest } = await second.job("job_status", { job_id: id });
    expect(job).toMatchObject({ status: "interrupted", partial: { files: expect.any(String) } });
    expect(job.cost_usd).toBeGreaterThan(0);
    expect(rest).toEqual([]);
    // It is over for good: neither a cancel nor time changes it.
    expect((await second.job("job_cancel", { job_id: id })).job.status).toBe("interrupted");
    await quiet();
    expect(model.requests).toBe(asked);
    expect((await second.job("job_status", { job_id: id })).job).toMatchObject({ status: "interrupted", updated_at: job.updated_at });
  }, 120_000);

  it.skipIf(!POSIX)("diagnose stopped by another server: the one that runs it closes its browser", async () => {
    const [one, other] = await Promise.all([McpServer.start(), McpServer.start()]);
    // The first model call scores how the page looks; the second makes the diagnosis.
    model.answer = (n) => (n === 1 ? "{}" : null);
    const { job } = await one.job("diagnose", { url: siteUrl });
    expect(job).toMatchObject({ status: "running", total: expect.any(Number), doing: expect.any(String) });
    await waitUntil(60_000, () => model.requests === 2, "the diagnosis to ask the model a second time");
    const before = await other.job("job_status", { job_id: job.job_id });
    expect(before.job).toMatchObject({ status: "running", doing: "judging what the page showed", partial: { loads: expect.any(Array), screenshot: expect.any(String) } });
    expect(before.job.done).toBe(before.job.total! - 1);

    const { job: stopped } = await other.job("job_cancel", { job_id: job.job_id });
    expect(stopped).toMatchObject({ status: "cancelled", partial: before.job.partial, cost_usd: before.job.cost_usd });
    expect(stopped.cost_usd).toBeCloseTo(spentToday(), 8);
    expect(one.children()).toEqual([]);
    expect(model.dropped).toBe(1);
    await quiet();
    expect(model.requests).toBe(2);
    // Both say the same from now on.
    expect(await one.job("job_status", { job_id: job.job_id })).toEqual(await other.job("job_status", { job_id: job.job_id }));
  }, 120_000);

  it("diagnose that goes on to its end: the reply is there later, also from another server, and its cost is the job's", async () => {
    model.answer = () => JSON.stringify({ executive_summary: "The page works.", visual_verdicts: [], findings: [] });
    const server = await McpServer.start(300);
    const { job } = await server.job("diagnose", { url: siteUrl });
    const over = await server.job("job_status", { job_id: job.job_id, wait_ms: 45_000 });
    expect(over).toMatchObject({ isError: false, job: { status: "completed" } });
    const result = DiagnoseResultSchema.parse(JSON.parse(over.rest[0]!));
    expect(result.executive_summary).toContain("The page works.");
    expect(over.job.done).toBe(over.job.total! - 1);
    expect(over.job.cost_usd).toBeCloseTo(result.cost_usd, 8);
    expect(over.job.cost_usd).toBeCloseTo(spentToday(), 8);
    const other = await McpServer.start();
    expect(await other.job("job_status", { job_id: job.job_id })).toEqual(over);
  }, 120_000);

  it.skipIf(!POSIX)("a server that is stopped while a job runs leaves no browser, and the job is interrupted", async () => {
    const first = await McpServer.start();
    const { id, asked } = await auditAtItsSecondCall(first);
    const browsers = first.children();
    expect(browsers.length).toBeGreaterThan(1);
    first.kill("SIGTERM");
    await waitUntil(8_000, () => running([first.pid, ...browsers]).length === 0, "the server and its browsers to end");
    const { state } = JSON.parse(fs.readFileSync(path.join(work, "home", "jobs", id, "state.json"), "utf8")) as { state: string };
    expect(state).toBe("interrupted");
    expect(model.requests).toBe(asked);
  }, 120_000);
});
