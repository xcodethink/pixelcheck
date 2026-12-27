/**
 * What the guard must leave alone in a run, with a real browser: pages the
 * user develops on this machine, which call other local servers under other
 * names (`localhost`, `127.0.0.1`, `app.localhost`), and the scenarios and
 * benchmark tasks that come with the package.
 *
 * Each local setup runs once behind the guard and once without: the servers
 * must receive the same requests and the steps must end the same way. No run
 * may list a refused address.
 *
 * The model is a stand-in server on this machine and the mailbox a stand-in
 * module; no call leaves it.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { executeBenchmarkTask } from "../../src/benchmark/executor.js";
import { loadTasks } from "../../src/benchmark/loader.js";
import { runBenchmark } from "../../src/benchmark/runner.js";
import type { NetGuardMode } from "../../src/core/net-guard/run-guard.js";
import { _setSystemProxyForTests } from "../../src/core/net-guard/system-proxy.js";
import { loadPersonaFile } from "../../src/core/persona.js";
import { runAudit } from "../../src/core/runner.js";
import { loadScenarios } from "../../src/core/scenario.js";
import { ProjectConfigSchema, ScenarioSchema, type NetworkGuardSummary, type Scenario } from "../../src/core/types.js";
import { startFixtureServer, type FixtureServer } from "../fixtures/test-site/server.js";
import { redirectOf, redirectTo } from "../helpers/redirects.js";

vi.mock("../../src/core/email.js", async (load) => {
  const mail = { id: "m", from: { address: "a@b.test" }, subject: "Welcome", intro: "", text: "Welcome", html: [], receivedAt: "2026-01-01T00:00:00Z" };
  return {
    ...(await load<object>()),
    createTempInbox: async () => ({ address: "inbox@mail.test", password: "p", token: "t", accountId: "a" }),
    waitForMessage: async () => mail,
  };
});

const NO_AGENT = process.env.PIXELCHECK_TEST_WITHOUT_AGENT === "1";

let tmp: string;
/** The app under test and a second local server (an API, a storage service). */
let APP = 0;
let API = 0;
let fixture: FixtureServer;
const servers: http.Server[] = [];
const hits: string[] = [];

function listen(name: string, handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  server.on("upgrade", (req, socket) => {
    hits.push(`${name} UPGRADE ${req.url}`);
    socket.destroy();
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

/** A page that loads from `other` in every way a page does. */
function appPage(other: string): string {
  const ws = other.replace(/^http/, "ws");
  return `<!doctype html><title>App</title><h1>App</h1>
<link rel="stylesheet" href="${other}/style.css">
<img src="/own.svg"><img src="${other}/picture.svg"><script src="${other}/script.js"></script>
<iframe src="${other}/frame"></iframe>
<div style="background: url(${other}/background.svg); width: 9px; height: 9px"></div>
<script>
  fetch("${other}/api").catch(() => {});
  fetch("${other}/plain", { mode: "no-cors" }).catch(() => {});
  fetch("${other}/post", { method: "POST", body: "x" }).catch(() => {});
  fetch("${other}/json", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
  new EventSource("${other}/events");
  try { new WebSocket("${ws}/ws"); } catch {}
  new Worker(URL.createObjectURL(new Blob(['fetch("${other}/worker", { mode: "no-cors" }).catch(() => {})'])));
</script>`;
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "net-guard-local-"));
  const handler =
    (name: string): http.RequestListener =>
    (req, res) => {
      const url = new URL(req.url!, "http://x");
      hits.push(`${name} ${req.method} ${url.pathname}`);
      req.resume();
      const headers: Record<string, string> = {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "*",
        // What some web frameworks' security defaults send on every answer.
        ...(url.searchParams.has("quiet") ? { "referrer-policy": "no-referrer" } : {}),
      };
      const other = url.searchParams.get("other");
      const type = url.pathname.endsWith(".svg") ? "image/svg+xml" : url.pathname.endsWith(".css") ? "text/css" : url.pathname.endsWith(".js") ? "text/javascript" : url.pathname.endsWith("/events") ? "text/event-stream" : "text/html";
      if (url.pathname.endsWith("/go")) return void res.writeHead(302, { ...headers, location: redirectOf(req.url, "other")! }).end();
      const link = `<title>Links</title><a id="link" href="${other}">Next</a><form method="post" action="${other}"><button id="send">Send</button></form>`;
      res.writeHead(200, { ...headers, "content-type": type }).end(
        type === "image/svg+xml"
          ? SVG
          : type === "text/css"
            ? `h1 { background: url(from-css.svg); }`
            : type !== "text/html"
              ? ""
              : url.pathname.endsWith("/links")
                ? link
                : url.pathname.endsWith("/app")
                  ? appPage(other!)
                  : "<!doctype html><title>Page</title><h1>Page</h1>",
      );
    };
  APP = await listen("app", handler("app"));
  API = await listen("api", handler("api"));
  fixture = await startFixtureServer();
  const model = http.createServer((req, res) => {
    req.resume().on("end", () => {
      const step = { action_type: "wait", instruction: "wait for the page", reasoning: "r" };
      const text = JSON.stringify({ steps: [step], ...step, confidence: 1, needs_replan: false, passed: true, violations: [], scores: [], issues: [] });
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
  servers.push(model);
  const port = await new Promise<number>((resolve) => model.listen(0, "127.0.0.1", () => resolve((model.address() as net.AddressInfo).port)));
  vi.stubEnv("ANTHROPIC_BASE_URL", `http://127.0.0.1:${port}`);
  vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
  vi.stubEnv("AUDIT_PLAN_CACHE_DISABLED", "1");
  vi.stubEnv("AUDIT_MEMORY_DISABLED", "1");
  for (const name of ["PIXELCHECK_ALLOW_HOSTS", "PIXELCHECK_ALLOW_PRIVATE", "PIXELCHECK_BLOCK_LOOPBACK", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
    vi.stubEnv(name, "");
  }
  _setSystemProxyForTests(null);
});

afterAll(async () => {
  _setSystemProxyForTests(undefined);
  vi.unstubAllEnvs();
  await fixture.close();
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const persona = { ...loadPersonaFile(path.resolve("personas", "uk-english-power-desktop.yaml")), id: "p", proxy_env: undefined };

interface Outcome {
  received: string[];
  steps: string[];
  network_guard?: NetworkGuardSummary;
}

async function run(scenarios: Scenario[], baseUrl: string, netGuard: NetGuardMode): Promise<Outcome> {
  hits.length = 0;
  const { audit } = await runAudit({
    config: ProjectConfigSchema.parse({ project_name: "t", base_url: baseUrl, budget_usd: 5 }),
    personas: new Map([[persona.id, persona]]),
    scenarios,
    matrix: scenarios.map((scenario) => ({ scenario, personaId: persona.id })),
    outputRoot: tmp,
    allowCustomHandlers: true,
    netGuard,
  });
  return {
    received: [...new Set(hits)].sort(),
    steps: audit.results.flatMap((r) => r.steps.map((s) => `${r.scenario_id} ${s.step_id} ${s.status}`)).sort(),
    network_guard: audit.network_guard,
  };
}

function scripted(id: string, steps: Array<Record<string, unknown>>): Scenario {
  return ScenarioSchema.parse({
    id,
    name: id,
    priority: "P1",
    goal: "g",
    applies_to: { personas: ["*"] },
    scoring_dimensions: ["completion"],
    steps,
  });
}

/** The same run behind the guard and without it. */
async function both(scenarios: Scenario[]): Promise<Outcome> {
  const guarded = await run(scenarios, "https://example.com", "auto");
  const free = await run(scenarios, "https://example.com", "off");
  expect(guarded.network_guard!.blocked, "refused addresses").toEqual([]);
  expect(guarded.received, "requests received").toEqual(free.received);
  expect(guarded.steps, "steps").toEqual(free.steps);
  return guarded;
}

const EVERY_WAY = [
  "GET api",
  "GET background.svg",
  "GET events",
  "GET frame",
  "GET from-css.svg",
  "GET picture.svg",
  "GET plain",
  "GET script.js",
  "GET style.css",
  "GET worker",
  "OPTIONS json",
  "POST json",
  "POST post",
  "UPGRADE ws",
];

/** Each setup has a path of its own, so that its requests can be told apart; a second visit is to a page that sends no Referer. */
const VARIANTS = ["", "&quiet"];

it("lets a page on this machine load from a second local server, under another name", async () => {
  const pairs = [
    ["localhost", "127.0.0.1"],
    ["127.0.0.1", "localhost"],
    ["app.localhost", "api.localhost"],
    // On Windows no program can connect to 0.0.0.0, so without the guard
    // there is nothing to compare with.
    ...(process.platform === "win32" ? [] : [["0.0.0.0", "127.0.0.1"], ["localhost", "0.0.0.0"]]),
  ];
  const { received } = await both(
    pairs.map(([page, other]) =>
      scripted(
        `${page}-${other}`,
        VARIANTS.flatMap((variant, i) => {
          const to = redirectTo(`http://${other}:${API}/${page}-${other}-${i}`);
          return [
            { id: `open${i}`, type: "visit", url: `http://${page}:${APP}/app?other=${to}${variant}` },
            { id: `wait${i}`, type: "wait_for", ms: 1000 },
          ];
        }),
      ),
    ),
  );
  for (const [page, other] of pairs) {
    for (const i of [0, 1]) {
      const own = `/${page}-${other}-${i}/`;
      expect(received.filter((r) => r.startsWith("api") && r.includes(own)).map((r) => r.replace("api ", "").replace(own, "")), own).toEqual(EVERY_WAY);
    }
  }
}, 180_000);

it("lets a page on this machine lead to a second local server, by a redirect, a link and a form", async () => {
  const file = path.join(tmp, "click.mjs");
  fs.writeFileSync(
    file,
    `export default async (step, ctx) => {
  await ctx.page.click(step.inputs.selector);
  await ctx.page.waitForSelector("h1", { timeout: 10000 });
  return { status: ctx.page.url().includes("/arrived") ? "pass" : "fail" };
};`,
  );
  const click = (id: string, selector: string): Record<string, unknown> => ({ id, type: "custom", handler: pathToFileURL(file).href, inputs: { selector } });
  const pairs = [
    ["localhost", "127.0.0.1"],
    ["localhost", "localhost"],
  ];
  const { received, steps } = await both(
    pairs.map(([page, other]) =>
      scripted(
        `${page}-${other}`,
        VARIANTS.flatMap((variant, i) => {
          const to = redirectTo(`http://${other}:${API}/${page}-${other}-${i}/arrived`);
          const links = `http://${page}:${APP}/links?other=${to}${variant}`;
          return [
            { id: `redirect${i}`, type: "visit", url: `http://${page}:${APP}/go?other=${to}${variant}` },
            { id: `links${i}`, type: "visit", url: links },
            click(`link${i}`, "#link"),
            { id: `links-again${i}`, type: "visit", url: links },
            click(`form${i}`, "#send"),
          ];
        }),
      ),
    ),
  );
  expect(steps.filter((s) => !s.endsWith(" pass"))).toEqual([]);
  expect(steps).toHaveLength(pairs.length * 10);
  expect(received.filter((r) => r.endsWith("/arrived"))).toHaveLength(pairs.length * 4);
}, 180_000);

/** On the fixture site instead of the placeholder address. */
describe("what comes with the package", () => {
  it.skipIf(NO_AGENT)("the bundled scenarios", async () => {
    const dir = path.join(tmp, "bundled");
    fs.mkdirSync(dir);
    const files = fs.readdirSync("scenarios").filter((f) => f.endsWith(".yaml"));
    for (const file of files) {
      const text = fs.readFileSync(path.join("scenarios", file), "utf8");
      fs.writeFileSync(
        path.join(dir, file),
        text
          .replaceAll("https://your-app.example.com", fixture.url)
          .replaceAll("${env.BASE_URL}", fixture.url)
          // The fixture site has no dashboard to wait half a minute for.
          .replaceAll("timeout: 30000", "timeout: 500"),
      );
    }
    const { steps, network_guard } = await run([...loadScenarios(dir).values()], fixture.url, "auto");
    expect(network_guard).toMatchObject({ status: "on", blocked: [] });
    expect(files.length).toBeGreaterThan(4);
    for (const file of files) expect(steps.some((s) => s.startsWith(path.basename(file, ".yaml"))), file).toBe(true);
  }, 240_000);

  it.skipIf(NO_AGENT)("the benchmark tasks", async () => {
    const dir = path.join(tmp, "tasks");
    fs.mkdirSync(dir);
    for (const f of fs.readdirSync("benchmarks/local-mini")) {
      fs.writeFileSync(path.join(dir, f), fs.readFileSync(path.join("benchmarks/local-mini", f), "utf8").replaceAll("{{FIXTURE_URL}}", fixture.url));
    }
    const report = await runBenchmark({
      tasks: loadTasks(dir),
      config: ProjectConfigSchema.parse({ project_name: "t", base_url: fixture.url, budget_usd: 5 }),
      personas: new Map([[persona.id, persona]]),
      outputDir: fs.mkdtempSync(path.join(tmp, "bench-")),
      tag: "t",
      execute: executeBenchmarkTask,
      netGuard: "auto",
    });
    expect(report.tasks).toHaveLength(3);
    expect(report.network_guard).toMatchObject({ status: "on", blocked: [] });
  }, 240_000);
});
