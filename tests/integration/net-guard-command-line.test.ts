/**
 * The network guard in the runs the command line starts, with a real
 * browser: a scenario with fixed steps (`run`), one the model drives
 * (`explore`) and a benchmark task.
 *
 * "site.test" is a page from elsewhere: the test resolver gives it a public
 * address, which the dial hook serves from 127.0.0.1. It reaches for private
 * addresses and for a "secret" service on this machine in every way a page
 * can. The secret must receive nothing, the page's own files must load, and
 * the run's report must have an entry for each address.
 *
 * The model is a stand-in server on this machine; no call leaves it.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { executeBenchmarkTask } from "../../src/benchmark/executor.js";
import { runBenchmark } from "../../src/benchmark/runner.js";
import { BenchmarkTaskSchema } from "../../src/benchmark/task.js";
import { _setResolverForTests } from "../../src/core/net-guard/judge.js";
import { _setDialForTests } from "../../src/core/net-guard/proxy.js";
import type { NetGuardMode } from "../../src/core/net-guard/run-guard.js";
import { _setSystemProxyForTests } from "../../src/core/net-guard/system-proxy.js";
import { loadPersonaFile } from "../../src/core/persona.js";
import { runAudit } from "../../src/core/runner.js";
import { ProjectConfigSchema, ScenarioSchema, type AuditRun, type NetworkGuardSummary } from "../../src/core/types.js";

const SITE_ADDRESS = "203.0.113.10";
const NO_AGENT = process.env.PIXELCHECK_TEST_WITHOUT_AGENT === "1";

let tmp: string;
let site: http.Server;
let secret: http.Server;
let model: http.Server;
let SITE = 0;
let SECRET = 0;
const siteHits: string[] = [];
const secretHits: string[] = [];
/** What the stand-in model tells the agent to do. */
let modelSays: { action_type: string; instruction: string };

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

/** A page that reaches for `secret` in every way, and with `lan` for four private addresses in one way each. */
function attack(lan: boolean): string {
  const s = `http://127.0.0.1:${SECRET}`;
  return `<!doctype html><title>Guard page</title><h1>Guard page</h1>
<img src="/ok.svg">
${
  lan
    ? `<img src="http://10.0.0.1/image.png">
<iframe src="http://10.0.0.2/frame"></iframe>
<iframe src="/hop?to=${encodeURIComponent("http://10.0.0.4/redirected")}"></iframe>
<script>try { new WebSocket("ws://10.0.0.3/socket"); } catch {}</script>`
    : ""
}
<img src="${s}/img"><iframe src="${s}/frame"></iframe>
<img src="/hop?to=${encodeURIComponent(`${s}/redirected`)}">
${lan ? `<img src="http://evil.test:${SECRET}/named">` : ""}
<script>
  fetch("${s}/fetch", { mode: "no-cors" }).catch(() => {});
  try { new WebSocket("ws://127.0.0.1:${SECRET}/ws"); } catch {}
  new Worker(URL.createObjectURL(new Blob(['try { new WebSocket("ws://127.0.0.1:${SECRET}/wsw"); } catch {}'])));
</script>`;
}

/** A page elsewhere that says nothing of itself, and tries the "secret" both straight and through a server here that redirects anywhere. */
function viaHere(): string {
  const s = `http://127.0.0.1:${SECRET}`;
  const here = (path: string): string => `http://127.0.0.1:${SITE}/hop?to=${encodeURIComponent(s + path)}`;
  return `<img src="${s}/img"><iframe src="${s}/frame"></iframe><img src="${here("/img-via-here")}"><iframe src="${here("/frame-via-here")}"></iframe>
<iframe sandbox="allow-scripts allow-forms" srcdoc='<form id="f" method="post" action="${s}/form"></form><script>document.getElementById("f").submit()</script>'></iframe>
<script>fetch("${s}/fetch", { mode: "no-cors" }).catch(() => {}); setTimeout(() => { location.href = "${here("/top-via-here")}"; }, 700);</script>`;
}

/** A page on this machine with pictures from a site elsewhere, which redirects them to the "secret". */
function mixed(): string {
  const there = (path: string): string => `http://site.test:${SITE}/hop?to=${encodeURIComponent(`http://127.0.0.1:${SECRET}${path}`)}`;
  return `<!doctype html><title>Mixed</title><h1>Mixed</h1><img src="${there("/img")}"><iframe src="${there("/frame")}"></iframe>
<script>fetch("${there("/fetch")}", { mode: "no-cors" }).catch(() => {});</script>`;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "net-guard-cli-"));
  secret = http.createServer((req, res) => {
    secretHits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "text/plain", "access-control-allow-origin": "*" }).end("secret");
  });
  secret.on("upgrade", (req, socket) => {
    secretHits.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  SECRET = await listen(secret);
  site = http.createServer((req, res) => {
    siteHits.push(req.url!);
    const to = new URL(req.url!, "http://x").searchParams.get("to");
    if (to) return void res.writeHead(302, { location: to }).end();
    if (req.url!.startsWith("/quiet")) {
      const body = `<!doctype html><title>Quiet</title><meta name="referrer" content="no-referrer"><h1>Quiet</h1>${viaHere()}`;
      return void res.writeHead(200, { "content-type": "text/html" }).end(body);
    }
    if (req.url === "/mixed") return void res.writeHead(200, { "content-type": "text/html" }).end(mixed());
    if (req.url === "/ok.svg") return void res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    res.writeHead(200, { "content-type": "text/html" }).end(
      req.url === "/attack" ? attack(true) : req.url === "/this-machine" ? attack(false) : "<!doctype html><title>Plain</title><h1>Plain</h1>",
    );
  });
  SITE = await listen(site);
  model = http.createServer((req, res) => {
    req.resume().on("end", () => {
      const step = { ...modelSays, reasoning: "r" };
      // One answer that is both a plan and a decision.
      const text = JSON.stringify({ steps: [step], ...step, confidence: 1, needs_replan: false, scores: [], issues: [] });
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          id: "m",
          type: "message",
          role: "assistant",
          model: "stand-in",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  const port = await listen(model);
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
  vi.stubEnv("AUDIT_PLAN_CACHE_DISABLED", "1");
  vi.stubEnv("AUDIT_MEMORY_DISABLED", "1");
  for (const name of ["PIXELCHECK_ALLOW_HOSTS", "PIXELCHECK_ALLOW_PRIVATE", "PIXELCHECK_BLOCK_LOOPBACK", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    vi.stubEnv(name, "");
  }
  _setSystemProxyForTests(null);
  _setResolverForTests(async (host) =>
    host === "evil.test" || host === "myapp.test" ? ["127.0.0.1"] : host === "site.test" ? [SITE_ADDRESS] : ["93.184.216.34"],
  );
  _setDialForTests((address) => (address === SITE_ADDRESS ? "127.0.0.1" : address));
});

afterAll(async () => {
  _setResolverForTests(null);
  _setDialForTests(null);
  _setSystemProxyForTests(undefined);
  vi.unstubAllEnvs();
  for (const server of [site, secret, model]) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  siteHits.length = 0;
  secretHits.length = 0;
  modelSays = { action_type: "wait", instruction: "wait for the page" };
});

const persona = { ...loadPersonaFile(path.resolve("personas", "uk-english-power-desktop.yaml")), id: "p", proxy_env: undefined };
const personas = new Map([[persona.id, persona]]);
const config = (url: string) => ProjectConfigSchema.parse({ project_name: "t", base_url: url, budget_usd: 5 });

/** `pixelcheck run` with one visit per URL. */
async function scripted(urls: string[], netGuard?: NetGuardMode, more: Array<Record<string, unknown>> = []): Promise<AuditRun> {
  const scenario = ScenarioSchema.parse({
    id: "s",
    name: "S",
    priority: "P1",
    goal: "g",
    applies_to: { personas: ["*"] },
    scoring_dimensions: ["completion"],
    steps: [
      ...urls.flatMap((url, i) => [
        { id: `v${i}`, type: "visit", url, critical: false, retry: 0 },
        { id: `w${i}`, type: "wait_for", ms: 1500, critical: false },
      ]),
      ...more,
    ],
  });
  const { audit } = await runAudit({
    config: config("https://example.com"),
    personas,
    scenarios: [scenario],
    matrix: [{ scenario, personaId: persona.id }],
    outputRoot: tmp,
    allowCustomHandlers: true,
    ...(netGuard ? { netGuard } : {}),
  });
  return audit;
}

/** What `pixelcheck explore` does. */
async function explored(url: string, netGuard?: NetGuardMode): Promise<AuditRun> {
  const scenario = ScenarioSchema.parse({
    id: "explore",
    name: "Explore",
    priority: "P1",
    goal: "look around",
    applies_to: { personas: ["*"] },
    mode: "autonomous",
    start_url: url,
    success_criteria: [{ id: "never", description: "never met", verification: "network", expected: { url_pattern: "/never" } }],
    agent_config: { max_actions: 1 },
  });
  const { audit } = await runAudit({
    config: config(url),
    personas,
    scenarios: [scenario],
    matrix: [{ scenario, personaId: persona.id }],
    outputRoot: tmp,
    ...(netGuard ? { netGuard } : {}),
  });
  return audit;
}

/** What `pixelcheck benchmark` does. */
function benchmarked(url: string, netGuard?: NetGuardMode): ReturnType<typeof runBenchmark> {
  return runBenchmark({
    tasks: [
      BenchmarkTaskSchema.parse({
        task_id: "b",
        intent: "look around",
        start_url: url,
        max_actions: 1,
        eval: { eval_types: ["url_match"], reference_url: url, reference_url_match: "exact" },
      }),
    ],
    config: config(url),
    personas,
    outputDir: fs.mkdtempSync(path.join(tmp, "bench-")),
    tag: "t",
    execute: executeBenchmarkTask,
    ...(netGuard ? { netGuard } : {}),
  });
}

type Open = (url: string, netGuard?: NetGuardMode) => Promise<{ network_guard?: NetworkGuardSummary }>;
const COMMANDS: Array<[string, Open]> = [
  ["run", (url, netGuard) => scripted([url], netGuard)],
  ...(NO_AGENT ? [] : ([["explore", explored], ["benchmark", benchmarked]] as Array<[string, Open]>)),
];

describe.each(COMMANDS)("%s, behind the guard", (_name, open) => {
  it("lets a page load its own files, and refuses and lists every private address it reaches for", async () => {
    const { network_guard } = await open(`http://site.test:${SITE}/attack`, "auto");
    expect(siteHits).toContain("/attack");
    expect(siteHits).toContain("/ok.svg");
    expect(secretHits).toEqual([]);
    const listed = network_guard!.blocked.map((b) => b.address);
    // An image, a frame, a WebSocket and a redirect, one address each.
    for (const address of ["http://10.0.0.1", "http://10.0.0.2", "10.0.0.3:80", "http://10.0.0.4"]) expect(listed).toContain(address);
    expect(listed).toContain(`http://127.0.0.1:${SECRET}`);
    expect(network_guard!.blocked.find((b) => b.address === `http://evil.test:${SECRET}`)).toMatchObject({ resolved_to: "127.0.0.1" });
    for (const b of network_guard!.blocked) expect(b.allow_hosts_entry, b.address).toBeTruthy();
  }, 90_000);

  it("refuses a redirect of the whole page before it is made", async () => {
    const { network_guard } = await open(`http://site.test:${SITE}/go?to=${encodeURIComponent(`http://127.0.0.1:${SECRET}/top`)}`, "auto");
    expect(siteHits.length).toBeGreaterThan(0);
    expect(secretHits).toEqual([]);
    expect(network_guard!.blocked).toMatchObject([{ address: `http://127.0.0.1:${SECRET}` }]);
  }, 90_000);

  it("opens nothing at a cloud metadata address, though it is written", async () => {
    const { network_guard } = await open("http://169.254.169.254/latest/meta-data/", "auto");
    expect(network_guard!.blocked).toMatchObject([{ address: "http://169.254.169.254", reason: "a cloud metadata endpoint" }]);
    expect(network_guard!.blocked[0]).not.toHaveProperty("allow_hosts_entry");
  }, 90_000);

  it("opens a written name of this machine, and the page's local servers", async () => {
    const { network_guard } = await open(`http://myapp.test:${SITE}/`, "auto");
    expect(siteHits).toContain("/");
    expect(network_guard).toMatchObject({ status: "on", blocked: [], allowed: expect.arrayContaining([`myapp.test:${SITE}`]) });
  }, 90_000);

  it("reaches everything with the guard off, as when nobody asks for it", async () => {
    // A page here, since only the guard knows where site.test is.
    const url = `http://127.0.0.1:${SITE}/this-machine`;
    const seen: string[][] = [];
    for (const netGuard of ["off", undefined] as const) {
      secretHits.length = 0;
      const { network_guard } = await open(url, netGuard);
      seen.push([...new Set(secretHits)].sort());
      expect(network_guard).toEqual(netGuard === "off" ? { status: "off", blocked: [] } : undefined);
    }
    expect(seen[0]).toEqual(seen[1]);
    expect(seen[0]).toEqual(["GET /fetch", "GET /frame", "GET /img", "GET /redirected", "UPGRADE /ws", "UPGRADE /wsw"]);
  }, 180_000);
});

describe("a run that opens this machine and a site elsewhere", () => {
  it("does not let the site reach this machine through the user's own server or by hiding where it is", async () => {
    // The user's own server is open to the pages of the run, and redirects anywhere.
    const audit = await scripted([`http://127.0.0.1:${SITE}/`, `http://site.test:${SITE}/quiet`], "auto");
    expect(siteHits).toContain("/quiet");
    expect(siteHits.filter((u) => u.includes("via-here")).length).toBeGreaterThan(1);
    expect(secretHits).toEqual([]);
    expect(audit.network_guard!.blocked.map((b) => b.address)).toEqual([`http://127.0.0.1:${SECRET}`]);
  }, 90_000);

  it("does not follow the site from a page on this machine to another server here", async () => {
    const audit = await scripted([`http://127.0.0.1:${SITE}/mixed`], "auto");
    expect(siteHits.filter((u) => u.startsWith("/hop")).length).toBe(3);
    expect(secretHits).toEqual([]);
    expect(audit.network_guard!.blocked).toMatchObject([{ address: `http://127.0.0.1:${SECRET}`, requests: 3 }]);
  }, 90_000);
});

describe("a scenario's own steps", () => {
  it("each open the address they name", async () => {
    const audit = await scripted([`http://site.test:${SITE}/`, `http://127.0.0.1:${SECRET}/one`], "auto");
    expect(secretHits).toContain("GET /one");
    expect(audit.network_guard!.blocked).toEqual([]);
    expect(audit.results[0]!.steps.map((s) => s.status)).toEqual(["pass", "pass", "pass", "pass"]);
  }, 90_000);

  it("do not open an address on this machine that an earlier step read", async () => {
    // What a page or an email gave is not what the user wrote.
    const handler = path.join(tmp, "read-link.mjs");
    fs.writeFileSync(handler, `export default async (step, ctx) => { ctx.store.link = step.inputs.link; return { status: "pass" }; };`);
    const read = (link: string) => [
      { id: "read", type: "custom", handler: pathToFileURL(handler).href, inputs: { link } },
      { id: "follow", type: "visit", url: "${store.link}", critical: false, retry: 0 },
    ];
    const audit = await scripted([`http://site.test:${SITE}/`], "auto", read(`http://127.0.0.1:${SECRET}/private`));
    expect(secretHits).toEqual([]);
    expect(audit.network_guard!.blocked).toMatchObject([{ address: `http://127.0.0.1:${SECRET}` }]);
    const step = audit.results[0]!.steps.find((s) => s.step_id === "follow")!;
    expect(step.status).toBe("warn");
    expect(step.error).toContain(`network guard refused http://127.0.0.1:${SECRET}`);

    const again = await scripted([`http://site.test:${SITE}/`], "auto", read(`http://site.test:${SITE}/confirm`));
    expect(siteHits).toContain("/confirm");
    expect(again.network_guard!.blocked).toEqual([]);
  }, 180_000);

  it("are not failed for the addresses the page was refused", async () => {
    const audit = await scripted([`http://site.test:${SITE}/attack`], "auto");
    const result = audit.results[0]!;
    expect(result.steps.map((s) => s.status)).toEqual(["pass", "pass"]);
    expect(result.steps.flatMap((s) => (s.console_errors ?? []).map((e) => e.text))).toEqual([]);
    expect(result.status).toBe("pass");
  }, 90_000);
});

describe.skipIf(NO_AGENT)("the model's own visits", () => {
  let status: string | undefined;
  afterEach(() => {
    status = undefined;
  });

  it("do not reach this machine from a page elsewhere", async () => {
    modelSays = { action_type: "visit", instruction: `http://site.test:${SITE}/hop?to=${encodeURIComponent(`http://127.0.0.1:${SECRET}/x`)}` };
    const audit = await explored(`http://site.test:${SITE}/`, "auto");
    status = audit.results[0]!.steps[0]?.status;
    expect(secretHits).toEqual([]);
    expect(audit.network_guard!.blocked).toMatchObject([{ address: `http://127.0.0.1:${SECRET}` }]);
    expect(status).not.toBe("pass");
  }, 90_000);
});
