/**
 * A scripted scenario runs the same whether or not the natural-language
 * component is attached to its browser.
 *
 * Until now every audit unit had the component attached, used or not. A
 * scenario whose steps do not use it is now driven over Playwright's pipe
 * alone. Here the same scenarios go through `runAudit` both ways, against
 * pages on 127.0.0.1 in a real Chromium, and every step's result, the
 * unit's status, the network log and the files kept must be the same.
 *
 * It also checks the reason for the change: while a scripted scenario runs,
 * the browser listens on no TCP port. The same check on a run with the
 * component attached finds one, so it can see a port when there is one.
 *
 * The component makes no model call unless a step uses it, and none here
 * does; no key is set.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentNeed } from "../../src/core/needs-agent.js";
import { loadPersonaFile } from "../../src/core/persona.js";
import { ScenarioSchema, type ProjectConfig, type Scenario, type ScenarioRunResult } from "../../src/core/types.js";

/** Overrides the runner's decision; undefined leaves it to the real one. */
const forced = vi.hoisted(() => ({ need: undefined as AgentNeed | undefined, decided: [] as AgentNeed[] }));

vi.mock("../../src/core/needs-agent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/core/needs-agent.js")>();
  return {
    ...actual,
    agentNeed: (scenario: Scenario): AgentNeed => {
      const need = forced.need ?? actual.agentNeed(scenario);
      forced.decided.push(need);
      return need;
    },
  };
});

import { runAudit } from "../../src/core/runner.js";

const POSIX = process.platform !== "win32";
/**
 * CI runs this file once more with the component taken out of node_modules
 * (integration.yml). There is nothing to compare with then; the scenarios
 * must still run, by the runner's own decision.
 */
const NOT_INSTALLED = process.env.PIXELCHECK_TEST_WITHOUT_AGENT === "1";
const HANDLER = path.resolve("tests/fixtures/scripted-parity/hands-on.mjs");

const FORM = `<!doctype html><html lang="en"><title>Form</title>
<style>body{margin:16px;font:16px/1.4 sans-serif} #hover:hover{color:red} .far{margin-top:2400px}</style>
<h1>Sign up</h1>
<label>Name <input id="name"></label>
<label>Size <select id="size"><option>S</option><option>L</option></select></label>
<label><input type="checkbox" id="agree"> Agree</label>
<input type="file" id="file"><span id="hover">hover me</span>
<shadow-box></shadow-box><iframe id="inner" src="/inner" width="300" height="80"></iframe>
<button id="ask">Ask</button><button id="open">Open</button><button id="save">Save</button>
<p class="far" id="far">The end</p>
<script>
  globalThis.events = [];
  const note = (e) => events.push(e);
  customElements.define("shadow-box", class extends HTMLElement {
    connectedCallback() {
      this.attachShadow({ mode: "open" }).innerHTML = "<button>In shadow</button>";
      this.shadowRoot.querySelector("button").onclick = (e) => note("shadow " + e.isTrusted);
    }
  });
  document.querySelector("#name").addEventListener("change", (e) => note("name " + e.target.value));
  document.querySelector("#size").onchange = (e) => note("size " + e.target.value);
  document.querySelector("#agree").onchange = (e) => note("agree " + e.target.checked);
  document.querySelector("#file").onchange = async (e) => note("file " + (await e.target.files[0].text()));
  document.querySelector("#hover").onmouseenter = () => note("hover");
  document.querySelector("#ask").onclick = () => note("dialog " + prompt("Name it"));
  document.querySelector("#open").onclick = () => window.open("/popup", "_blank");
  onmessage = (e) => note("frame " + e.data);
  console.error("a console error");
  // Asked for only now, so the two errors always come in this order.
  document.body.append(Object.assign(new Image(), { src: "/missing.png" }));
  fetch("/api/data").then((r) => r.json()).then((d) => note("api " + d.n));
  setTimeout(() => document.body.insertAdjacentHTML("beforeend", '<p id="late">Arrived late</p>'), 400);
</script></html>`;

let server: http.Server;
let base: string;
let tmp: string;
/** Called when the browser asks for /probe, with the page still open. */
let onProbe: (() => void) | undefined;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scripted-without-agent-"));
  server = http.createServer((req, res) => {
    const html = (body: string, headers: http.OutgoingHttpHeaders = {}): void => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", ...headers });
      res.end(body);
    };
    const { pathname } = new URL(req.url ?? "/", "http://127.0.0.1");
    if (pathname === "/start") return void res.writeHead(302, { location: "/form" }).end();
    if (pathname === "/form") return html(FORM, { "set-cookie": "visited=yes; Path=/" });
    if (pathname === "/inner") return html(`<button id="in-frame" onclick="parent.postMessage('clicked','*')">In frame</button>`);
    if (pathname === "/popup") return html("<!doctype html><title>Popup</title><p>Second window</p>");
    if (pathname === "/api/data") return void res.writeHead(200, { "content-type": "application/json" }).end('{"n":7}');
    if (pathname === "/gone") {
      res.writeHead(410, { "content-type": "text/html" });
      return void res.end("<h1>Gone</h1>");
    }
    if (pathname === "/probe") {
      onProbe?.();
      return html("<!doctype html><title>Probe</title><h1>Probe</h1>");
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

function scenario(id: string, steps: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}): Scenario {
  return ScenarioSchema.parse({
    id,
    name: id,
    priority: "P1",
    goal: "g",
    applies_to: { personas: ["*"] },
    scoring_dimensions: ["completion"],
    steps: steps.map((s, i) => ({ id: `s${i + 1}`, retry: 0, ...s })),
    ...extra,
  });
}

function config(): ProjectConfig {
  return {
    project_name: "scripted-without-agent",
    base_url: base,
    default_concurrency: 1,
    default_timeout_ms: 30_000,
    default_locale: "en",
    cost_mode: "balanced",
    budget_usd: 0.01,
    redact_patterns: [],
    models: {
      default: "claude-sonnet-4-6",
      critic: "claude-sonnet-4-6",
      computer_use: "claude-opus-4-6",
      planner: "claude-opus-4-6",
      navigator: "claude-sonnet-4-6",
      replan: "claude-sonnet-4-6",
      navigator_economy: "claude-haiku-4-5-20251001",
    },
  } as unknown as ProjectConfig;
}

interface Run {
  result: ScenarioRunResult;
  /** What the run left on disk, by path inside the run folder. */
  files: string[];
  requests: string[];
}

async function run(s: Scenario, personaFile: string, need?: AgentNeed): Promise<Run> {
  const persona = { ...loadPersonaFile(path.resolve("personas", personaFile)), id: "p", proxy_env: undefined };
  const outputRoot = fs.mkdtempSync(path.join(tmp, "run-"));
  forced.need = need;
  try {
    const { audit } = await runAudit({
      config: config(),
      personas: new Map([[persona.id, persona]]),
      scenarios: [s],
      matrix: [{ scenario: s, personaId: persona.id }],
      outputRoot,
      recordTrace: true,
      allowCustomHandlers: true,
    });
    const unitDir = path.join(outputRoot, audit.run_id, `p__${s.id}`);
    const files = (fs.readdirSync(unitDir, { recursive: true }) as string[])
      .filter((f) => fs.statSync(path.join(unitDir, f)).isFile())
      // The trace's own pieces are named by run and by the moment of each frame.
      .filter((f) => !/^trace[/\\]/.test(f) || f.endsWith("trace.zip"))
      // A video's name is random.
      .map((f) => f.replace(/[^/\\]+\.webm$/, "clip.webm"))
      .sort();
    const har = JSON.parse(fs.readFileSync(path.join(unitDir, "network.har"), "utf8")) as {
      log: { entries: Array<{ request: { method: string; url: string }; response: { status: number } }> };
    };
    const requests = har.log.entries.map((e) => `${e.request.method} ${e.request.url} ${e.response.status}`).sort();
    return { result: audit.results[0]!, files, requests };
  } finally {
    forced.need = undefined;
  }
}

/** A step's result without what differs between any two runs: times, and where the files are. */
function comparable(run: Run): unknown {
  const clean = (value: unknown): unknown =>
    JSON.parse(
      JSON.stringify(value, (key, v: unknown) => {
        if (/^(duration_ms|timestamp|ts|screenshot|screenshot_sha256|filepath|loaded_at)$/.test(key)) return undefined;
        return typeof v === "string" ? v.replaceAll(tmp, "<tmp>").replace(/run-[A-Za-z0-9]+[/\\][^/\\]+/g, "<run>") : v;
      }) ?? "null",
    );
  return {
    status: run.result.status,
    issues: clean(run.result.issues),
    steps: clean(run.result.steps),
    files: run.files,
    requests: run.requests,
  };
}

const SCENARIOS: Array<[string, string, () => Scenario]> = [
  [
    "a redirect, waits, DOM checks, a screenshot, and a user's own code on a form",
    "uk-english-power-desktop.yaml",
    () =>
      scenario("form", [
        { type: "visit", url: `${base}/start` },
        { type: "wait_for", selector: "#late" },
        { type: "wait_for", text: "Arrived late" },
        { type: "wait_for", ms: 200 },
        { type: "assert_dom", selector: "h1", expected: { text_contains: "Sign up", count: 1, visible: true } },
        { type: "custom", handler: HANDLER },
        { type: "assert_a11y" },
        { type: "screenshot", label: "after" },
      ]),
  ],
  [
    "steps that fail, and a page that answers with an error",
    "uk-english-power-desktop.yaml",
    () =>
      scenario("failing", [
        { type: "visit", url: `${base}/gone` },
        { type: "assert_dom", selector: "#nowhere", expected: { visible: true }, timeout: 500 },
        { type: "wait_for", selector: "#nowhere", timeout: 500 },
        { type: "visit", url: "http://127.0.0.1:9/" },
        { type: "wait_for", text: "never", timeout: 500, critical: true },
        { type: "visit", url: `${base}/form` },
      ]),
  ],
  [
    "a persistent profile",
    "uk-english-power-desktop.yaml",
    () =>
      scenario(
        "profile",
        [
          { type: "visit", url: `${base}/form` },
          { type: "wait_for", selector: "#late" },
          { type: "custom", handler: HANDLER },
          { type: "screenshot" },
        ],
        { persistent_storage: true },
      ),
  ],
];

describe("a scripted scenario, with and without the component attached", () => {
  it.each(SCENARIOS)("gives the same result: %s", async (_name, personaFile, make) => {
    const plain = await run(make(), personaFile, NOT_INSTALLED ? undefined : "none");
    if (!NOT_INSTALLED) {
      const attached = await run(make(), personaFile, "required");
      expect(comparable(plain)).toEqual(comparable(attached));
    }
    // Not two empty runs: the steps ran, the user's code worked the page and the files are there.
    expect(plain.result.steps.length).toBeGreaterThan(3);
    const custom = plain.result.steps.find((x) => x.step_type === "custom");
    if (custom) {
      expect(custom.error).toBeUndefined();
      const { log, popup, cookies } = custom.output as { log: string[]; popup: unknown; cookies: string[] };
      expect([...log].sort()).toEqual([
        "agree true",
        "api 7",
        "dialog from the dialog",
        "file hello",
        "frame clicked",
        "hover",
        "name Ada",
        "shadow true",
        "size L",
      ]);
      expect(popup).toEqual({ title: "Popup", opener: true });
      expect(cookies).toEqual(["visited=yes"]);
    }
    expect(plain.requests.length).toBeGreaterThan(0);
    expect(plain.files).toContain("network.har");
  }, 120_000);

  it.skipIf(NOT_INSTALLED)("gives the same result on a phone persona", async () => {
    const phone = fs
      .readdirSync("personas")
      .find((f) => loadPersonaFile(path.resolve("personas", f)).device_class === "mobile")!;
    const make = SCENARIOS[0]![2];
    const attached = await run(make(), phone, "required");
    const plain = await run(make(), phone, "none");
    expect(comparable(plain)).toEqual(comparable(attached));
  }, 120_000);
});

/** Process groups this process leads children in: each Chromium it launched. */
function browserGroups(): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,pgid=,args="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  return out.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m && m[1] === m[3] && Number(m[2]) === process.pid && /--remote-debugging-p/.test(m[4]!) ? [Number(m[1])] : [];
  });
}

/** TCP ports the processes of `pgid` listen on. */
function listeningPorts(pgid: number): number[] {
  if (process.platform === "darwin") {
    let out = "";
    try {
      out = execFileSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-a", "-g", String(pgid)], { encoding: "utf8" });
    } catch (err) {
      // lsof exits 1 when nothing matches.
      out = String((err as { stdout?: string }).stdout ?? "");
    }
    return [...out.matchAll(/:(\d+) \(LISTEN\)/g)].map((m) => Number(m[1]));
  }
  // Linux: the listening sockets in /proc, matched to the group's open files.
  const listening = new Map<string, number>();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!fs.existsSync(table)) continue;
    for (const line of fs.readFileSync(table, "utf8").split("\n").slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[3] === "0A") listening.set(f[9]!, parseInt(f[1]!.split(":")[1]!, 16));
    }
  }
  const ports: number[] = [];
  for (const row of execFileSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" }).split("\n")) {
    const [pid, group] = row.trim().split(/\s+/).map(Number);
    if (group !== pgid) continue;
    let fds: string[] = [];
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        const inode = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(`/proc/${pid}/fd/${fd}`))?.[1];
        if (inode && listening.has(inode)) ports.push(listening.get(inode)!);
      } catch {
        // Closed since the listing.
      }
    }
  }
  return ports;
}

describe.skipIf(!POSIX)("ports the browser listens on while a scripted scenario runs", () => {
  async function portsDuring(s: Scenario, need?: AgentNeed): Promise<number[]> {
    let ports: number[] | undefined;
    onProbe = () => {
      const groups = browserGroups();
      if (groups.length !== 1) throw new Error(`expected one browser, found ${groups.length}`);
      ports = listeningPorts(groups[0]!);
    };
    try {
      const { result } = await run(s, "uk-english-power-desktop.yaml", need);
      expect(result.steps.map((x) => x.status)).toEqual(["pass", "pass"]);
    } finally {
      onProbe = undefined;
    }
    if (!ports) throw new Error("the page was never asked for");
    return ports;
  }

  const probe = (): Scenario =>
    scenario("probe", [
      { type: "visit", url: `${base}/probe` },
      { type: "assert_dom", selector: "h1", expected: { visible: true } },
    ]);

  it("none, by the runner's own decision", async () => {
    forced.decided.length = 0;
    expect(await portsDuring(probe())).toEqual([]);
    expect(forced.decided).toEqual(["none"]);
  }, 60_000);

  it.skipIf(NOT_INSTALLED)("the debugging port, when the component is attached", async () => {
    expect(await portsDuring(probe(), "required")).toHaveLength(1);
  }, 60_000);
});
