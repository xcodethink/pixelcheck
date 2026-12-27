/**
 * The network guard's place in a run: which addresses count as written, that
 * the address check before a run and each unit and benchmark task get one,
 * that what it refused is not held against the page, and that every report
 * says what it was.
 */
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ErrorSignalCollector } from "../src/agent/signals/errors.js";
import { NetworkSignalCollector } from "../src/agent/signals/network.js";
import { renderMarkdown, runBenchmark, type TaskExecution } from "../src/benchmark/runner.js";
import type { BenchmarkTask } from "../src/benchmark/task.js";
import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { probeThroughGuard } from "../src/core/net-guard/probe.js";
import { RunGuard } from "../src/core/net-guard/run-guard.js";
import { currentNetGuard } from "../src/core/net-guard/scope.js";
import { _setSystemProxyForTests } from "../src/core/net-guard/system-proxy.js";
import { defaultPersona, loadPersonas, resolveBundledPersonasDir } from "../src/core/persona.js";
import { writeHtmlReport, writeMarkdownSummary } from "../src/core/reporter.js";
import { writeSpaReport } from "../src/core/reporter-spa.js";
import { AuditRunSchema } from "../src/core/result-schema.js";
import { ProjectConfigSchema, ScenarioSchema, type AuditRun, type NetworkGuardSummary, type Scenario } from "../src/core/types.js";
import { preflightUrls } from "../src/core/url-preflight.js";
import { hostIsOpen, writtenUrls } from "../src/core/written-urls.js";
import { redirectOf, redirectTo } from "./helpers/redirects.js";

const personas = loadPersonas(resolveBundledPersonasDir()!);
const persona = defaultPersona(personas);

function scenario(steps: Array<Record<string, unknown>>, more: Record<string, unknown> = {}): Scenario {
  return ScenarioSchema.parse({
    id: "s1",
    name: "S1",
    priority: "P1",
    goal: "g",
    applies_to: { personas: ["*"] },
    scoring_dimensions: ["completion"],
    steps: steps.map((s, i) => ({ id: `s${i}`, ...s })),
    ...more,
  });
}

let dir: string;
let server: http.Server;
let base: string;
let hits: string[];

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-in-runs-"));
  for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "PIXELCHECK_ALLOW_HOSTS", "PIXELCHECK_ALLOW_PRIVATE", "PIXELCHECK_BLOCK_LOOPBACK"]) {
    vi.stubEnv(name, "");
  }
  _setSystemProxyForTests(null);
  _setResolverForTests(async (host) => {
    if (host === "myapp.test") return ["127.0.0.1"];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
  });
  hits = [];
  server = http.createServer((req, res) => {
    hits.push(req.url!);
    const to = redirectOf(req.url);
    if (to) res.writeHead(302, { location: to }).end();
    else res.end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://localhost:${(server.address() as net.AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  _setSystemProxyForTests(undefined);
  _setResolverForTests(null);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the addresses a user wrote", () => {
  it("are the config's, the scenario's start and each step's, with their values filled in", () => {
    vi.stubEnv("STAGING_HOST", "staging.internal:8443");
    const urls = writtenUrls(
      { base_url: "http://localhost:3000", admin_url: "https://admin.internal" },
      scenario(
        [
          { type: "visit", url: "https://${env.STAGING_HOST}/${persona.locale}" },
          { type: "visit", url: "http://10.0.0.5:8080/orders/${store.order}" },
          { type: "wait_for", ms: 1 },
        ],
        { start_url: "http://myapp.test:4000/" },
      ),
      persona,
    );
    expect(urls).toEqual([
      "http://localhost:3000",
      "https://admin.internal",
      "http://myapp.test:4000/",
      `https://staging.internal:8443/${persona.locale}`,
      "http://10.0.0.5:8080/orders/${store.order}",
    ]);
  });

  it("are not the ones a page or an email gave, nor one that names a secret", () => {
    const urls = writtenUrls(
      { base_url: "https://example.com" },
      scenario([
        { type: "visit", url: "${store.link}" },
        { type: "visit", url: "https://${store.host}/x" },
        { type: "visit", url: "http://10.0.0.5:${store.port}/" },
        { type: "visit", url: "https://${env.ANTHROPIC_API_KEY}.example/" },
      ]),
      persona,
    );
    expect(urls).toEqual(["https://example.com"]);
  });

  it("have a host the user chose", () => {
    expect(hostIsOpen("https://example.com/${store.path}?q=${store.q}")).toBe(false);
    expect(hostIsOpen("${store.link}")).toBe(true);
    expect(hostIsOpen("https://${store.sub}.example.com/")).toBe(true);
    expect(hostIsOpen("https://user:${store.x}@example.com/")).toBe(true);
  });
});

describe("the address check before a run", () => {
  const check = async (s: Scenario) => {
    const run = await RunGuard.prepare("auto", [persona]);
    return preflightUrls([{ scenario: s, persona }], {
      guard: { run, urls: (sc, p) => writtenUrls({ base_url: base }, sc, p) },
    });
  };

  it("asks for the addresses written, and follows a redirect between them", async () => {
    expect(await check(scenario([{ type: "visit", url: `${base}/a` }, { type: "visit", url: `${base}/?to=${redirectTo("/b")}` }]))).toEqual([]);
    expect(hits.sort()).toEqual(["/?to=%2Fb", "/a", "/b"]);
  });

  it("stops at a redirect to an address nobody wrote, once, and says how to allow it", async () => {
    const inner = http.createServer((_req, res) => {
      hits.push("inner");
      res.end("internal");
    });
    await new Promise<void>((r) => inner.listen(0, "127.0.0.1", r));
    const port = (inner.address() as net.AddressInfo).port;
    try {
      const url = `${base}/?to=${redirectTo(`http://localhost:${port}/`)}`;
      const issues = await check(scenario([{ type: "visit", url }]));
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({ url, status: "error" });
      expect(issues[0]!.message).toContain(`PIXELCHECK_ALLOW_HOSTS=localhost:${port}`);
      expect(issues[0]!.message).toContain("--no-guard");
      expect(hits).toHaveLength(1);
    } finally {
      inner.closeAllConnections();
      await new Promise((r) => inner.close(r));
    }
  });

  it("goes where it went before without a guard", async () => {
    const run = await RunGuard.prepare("off", [persona]);
    const issues = await preflightUrls([{ scenario: scenario([{ type: "visit", url: `${base}/?to=${redirectTo("/b")}` }]), persona }], {
      guard: { run, urls: () => [] },
    });
    expect(issues).toEqual([]);
    expect(hits).toEqual(["/?to=%2Fb", "/b"]);
  });
});

describe("a benchmark", () => {
  const task = (id: string, start: string, more: Partial<BenchmarkTask["eval"]> = {}): BenchmarkTask => ({
    task_id: id,
    intent: "do a thing",
    start_url: start,
    sites: [],
    tags: [],
    eval: { eval_types: ["string_match"], reference_answers: { must_include: ["yes"] }, reference_url_match: "exact", ...more },
  });
  const seen: Array<string[] | undefined> = [];
  const run = (tasks: BenchmarkTask[], netGuard?: "auto" | "off", execute?: () => Promise<TaskExecution>) =>
    runBenchmark({
      tasks,
      config: ProjectConfigSchema.parse({ project_name: "b", base_url: "https://example.com" }),
      personas,
      outputDir: path.join(dir, "bench"),
      tag: "t",
      ...(netGuard ? { netGuard } : {}),
      execute:
        execute ??
        (async () => {
          seen.push(currentNetGuard()?.policy.written?.map((r) => `${r.host}:${r.port}`));
          return done();
        }),
    });
  const done = (): TaskExecution => ({
    final_url: "https://example.com/",
    answer: "yes",
    getPage: async () => new EventEmitter() as unknown as Page,
    cleanup: async () => {},
    cost_usd: 0,
    duration_ms: 1,
    convergence_reason: "goal_met",
  });
  beforeEach(() => {
    seen.length = 0;
  });

  it("gives each task a guard of its own, open to the addresses the task names", async () => {
    const report = await run(
      [
        task("a", "http://localhost:3000/"),
        task("b", "http://localhost:4000/", { reference_url: "http://10.0.0.5:8080/x", program_html: [{ url: "http://localhost:5000/y", locator: "h1" }] } as Partial<BenchmarkTask["eval"]>),
      ],
      "auto",
    );
    expect(seen).toEqual([["localhost:3000"], ["localhost:4000", "10.0.0.5:8080", "localhost:5000"]]);
    expect(report.network_guard).toMatchObject({ status: "on", blocked: [] });
    expect(report.passed).toBe(2);
  });

  it("has none unless asked, and then says nothing of it", async () => {
    const report = await run([task("a", "http://localhost:3000/")]);
    expect(seen).toEqual([undefined]);
    expect(report).not.toHaveProperty("network_guard");
    expect(renderMarkdown(report)).not.toContain("Network guard");
  });

  it("reports what was refused, also in a task that failed", async () => {
    const report = await run([task("a", `${base}/`)], "auto", async () => {
      await probeThroughGuard("http://10.0.0.5:8080/", { headers: {}, timeoutMs: 2000 });
      throw new Error("the page did not open");
    });
    expect(report.network_guard!.blocked).toMatchObject([{ address: "http://10.0.0.5:8080", scenario_id: "a", persona_id: persona.id }]);
    expect(report.passed).toBe(0);
    const markdown = fs.readFileSync(path.join(dir, "bench", "benchmark.md"), "utf8");
    expect(markdown).toContain("## Network guard");
    expect(markdown).toContain("http://10.0.0.5:8080");
  });
});

describe("requests the guard refused", () => {
  class FakePage extends EventEmitter {}
  const request = (url: string, type = "image") => ({
    url: () => url,
    method: () => "GET",
    resourceType: () => type,
    failure: () => ({ errorText: "net::ERR_TUNNEL_CONNECTION_FAILED" }),
  });

  it("are not the page's failures, and one that failed by itself still is", async () => {
    const run = await RunGuard.prepare("auto", [persona]);
    await run.run({ persona, scenarioId: "s", urls: () => [] }, async () => {
      const page = new FakePage();
      const errors = new ErrorSignalCollector(page as unknown as Page);
      const network = new NetworkSignalCollector(page as unknown as Page);
      errors.start();
      network.start();
      await probeThroughGuard("http://10.0.0.5:8080/a.png", { headers: {}, timeoutMs: 2000 });
      const refused = request("http://10.0.0.5:8080/a.png");
      const broken = request("https://cdn.example/b.png");
      for (const r of [refused, broken]) page.emit("request", r);
      page.emit("response", { status: () => 403, url: () => refused.url(), request: () => refused });
      page.emit("requestfailed", broken);
      page.emit("console", {
        type: () => "error",
        text: () => "Failed to load resource: the server responded with a status of 403 (Forbidden)",
        location: () => ({ url: refused.url(), lineNumber: 0 }),
      });
      expect(errors.snapshot().records.map((r) => r.url)).toEqual(["https://cdn.example/b.png"]);
      const signal = network.snapshot();
      expect(signal.failures.map((f) => f.url)).toEqual(["https://cdn.example/b.png"]);
      expect(signal.total_requests).toBe(2);
      expect(signal.status_counts).toEqual({ err: 1 });
      expect(network.findMatching({ url_pattern: "10.0.0.5" })).toEqual([]);
    });
  });
});

describe("the reports", () => {
  const network_guard: NetworkGuardSummary = {
    status: "partial",
    allowed: ["localhost:3000"],
    blocked: [
      { address: "http://10.0.0.5:8080", reason: "a private network address", requests: 3, allow_hosts_entry: "10.0.0.5:8080", scenario_id: "s1", persona_id: "p1" },
    ],
    notes: ["Pages were opened without the network guard: <b>because</b>."],
  };
  const audit = (guard?: NetworkGuardSummary): AuditRun =>
    ({
      schema_version: "3.0.0",
      run_id: "r1",
      project_name: "p",
      base_url: "http://localhost:3000",
      started_at: "2026-01-01T00:00:00.000Z",
      finished_at: "2026-01-01T00:00:01.000Z",
      duration_ms: 1000,
      tag: "t",
      results: [],
      summary: {
        total: 0,
        pass: 0,
        warn: 0,
        fail: 0,
        total_issues: 0,
        critical_issues: 0,
        overall_score: 0,
        total_cost_usd: 0,
        by_dimension: {},
        by_persona: {},
        by_scenario: {},
      },
      ...(guard ? { network_guard: guard } : {}),
    }) as unknown as AuditRun;

  it("each name the refused address, why, and how to allow it, with the text escaped", () => {
    const files = [writeMarkdownSummary(audit(network_guard), dir), writeHtmlReport(audit(network_guard), dir), writeSpaReport(audit(network_guard), dir)];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      expect(text, file).toContain("http://10.0.0.5:8080 (a private network address), 3 requests, in s1 with p1");
      expect(text, file).toContain("PIXELCHECK_ALLOW_HOSTS=10.0.0.5:8080");
      expect(text, file).toContain("without the network guard");
      if (file.endsWith(".html")) expect(text, file).not.toContain("<b>because</b>");
    }
  });

  it("say nothing of a guard that had nothing to refuse, or that was not asked for", () => {
    for (const guard of [undefined, { status: "on", blocked: [] } as NetworkGuardSummary]) {
      for (const file of [writeMarkdownSummary(audit(guard), dir), writeHtmlReport(audit(guard), dir)]) {
        expect(fs.readFileSync(file, "utf8"), file).not.toMatch(/network guard/i);
      }
    }
  });

  it("fit the published schema", () => {
    expect(AuditRunSchema.shape.network_guard.parse(network_guard)).toEqual(network_guard);
  });
});
