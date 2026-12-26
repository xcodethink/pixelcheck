/**
 * What a user of `pixelcheck run` sees of the network guard: the terminal,
 * the exit code and the report, with the real command line (dist/cli.js, so
 * run `npm run build` first) and a real browser. The model is a
 * stand-in server on this machine that finds every page good: a run nobody
 * scored exits 1 by itself.
 *
 * The page under test is on this machine and asks for a private address
 * nobody wrote.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const CLI = path.resolve("dist", "cli.js");
/** A private address that nothing answers at. */
const PRIVATE = "10.255.255.1:8099";

let dir: string;
let server: http.Server;
let model: http.Server;
let port = 0;
let modelPort = 0;
const hits: string[] = [];

function listen(s: http.Server): Promise<number> {
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as net.AddressInfo).port)));
}

beforeAll(async () => {
  if (!fs.existsSync(CLI)) throw new Error(`Missing ${CLI}. Run \`npm run build\` before this test.`);
  server = http.createServer((req, res) => {
    hits.push(req.url!);
    if (req.url === "/moved") return void res.writeHead(302, { location: `http://${PRIVATE}/` }).end();
    res
      .writeHead(200, { "content-type": "text/html" })
      .end(`<!doctype html><title>App</title><h1>App</h1>${req.url === "/asks" ? `<img src="http://${PRIVATE}/pixel.png">` : ""}`);
  });
  model = http.createServer((req, res) => {
    req.resume().on("end", () => {
      const text = JSON.stringify({ scores: [{ dimension: "completion", score: 9, justification: "ok" }], issues: [] });
      const usage = { input_tokens: 1, output_tokens: 1 };
      const message = { id: "m", type: "message", role: "assistant", model: "stand-in", content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null, usage };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(message));
    });
  });
  port = await listen(server);
  modelPort = await listen(model);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-guard-"));
  fs.mkdirSync(path.join(dir, "personas"));
  fs.copyFileSync(path.resolve("personas", "uk-english-power-desktop.yaml"), path.join(dir, "personas", "uk.yaml"));
  fs.mkdirSync(path.join(dir, "scenarios"));
  fs.writeFileSync(path.join(dir, "config.yaml"), `project_name: guard\nbase_url: http://localhost:${port}\n`);
});

afterAll(async () => {
  for (const s of [server, model]) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  hits.length = 0;
});

/** `pixelcheck run` on one scenario that opens `page` and then runs `more`. */
async function run(page: string, args: string[] = [], env: Record<string, string> = {}, more = ""): Promise<{ code: number | null; out: string; report?: Record<string, unknown> }> {
  fs.writeFileSync(
    path.join(dir, "scenarios", "s.yaml"),
    `id: s
name: Guard
priority: P1
goal: open the page
applies_to:
  personas: [uk-english-power-desktop]
scoring_dimensions: [completion]
steps:
  - id: open
    type: visit
    url: http://localhost:${port}${page}
  - id: settle
    type: wait_for
    ms: 1000
  - id: rate
    type: assert_visual
    instruction: rate the page
    dimensions: [completion]
${more}`,
  );
  const reports = fs.mkdtempSync(path.join(dir, "reports-"));
  const full: NodeJS.ProcessEnv = { ...process.env, PIXELCHECK_HOME: path.join(dir, "home"), NO_COLOR: "1", FORCE_COLOR: "0" };
  for (const name of Object.keys(full)) {
    if (/^(ANTHROPIC_|PIXELCHECK_(ALLOW|BLOCK|UPSTREAM)|(HTTPS?|ALL|NO)_PROXY$)/i.test(name)) delete full[name];
  }
  const child = spawn(process.execPath, [CLI, "run", "--project", dir, "-o", reports, "--auto-consent", "--no-pdf", "--no-baseline", ...args], {
    cwd: dir,
    env: { ...full, ANTHROPIC_API_KEY: "placeholder", ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}`, ...env },
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  const audit = fs
    .readdirSync(reports, { recursive: true, encoding: "utf8" })
    .find((f) => path.basename(f) === "audit.json");
  return { code, out, ...(audit ? { report: JSON.parse(fs.readFileSync(path.join(reports, audit), "utf8")) } : {}) };
}

describe("pixelcheck run and the network guard", () => {
  it("opens the user's own local page, says nothing of the guard and exits 0", async () => {
    const { code, out, report } = await run("/plain");
    expect(out).not.toMatch(/network guard/i);
    expect(code, out).toBe(0);
    expect(report!.network_guard).toMatchObject({ status: "on", blocked: [], allowed: [`localhost:${port}`] });
  }, 90_000);

  it("names the address it refused, why, and how to allow it, and exits 1", async () => {
    const { code, out, report } = await run("/asks");
    expect(code, out).toBe(1);
    expect(out).toContain("The network guard refused requests the pages made to an address");
    expect(out).toContain(`http://${PRIVATE} (a private network address), 1 request, in s with uk-english-power-desktop`);
    expect(out).toContain(`PIXELCHECK_ALLOW_HOSTS=${PRIVATE}`);
    expect(out).toContain("--no-guard");
    expect(out).not.toMatch(/MCP/);
    expect(report!.network_guard).toMatchObject({ blocked: [{ address: `http://${PRIVATE}`, requests: 1 }] });
    // The page itself is fine.
    expect(report!.results).toMatchObject([{ status: "pass" }]);
    expect(report!.summary).toMatchObject({ pass: 1, fail: 0 });
  }, 90_000);

  it("refuses nothing with --no-guard, or once the address is allowed", async () => {
    // The browser gives the address up by itself after a while; the run does not wait for it.
    const off = await run("/asks", ["--no-guard"]);
    expect(off.code, off.out).toBe(0);
    expect(off.report!.network_guard).toEqual({ status: "off", blocked: [] });
    const allowed = await run("/asks", [], { PIXELCHECK_ALLOW_HOSTS: PRIVATE });
    expect(allowed.code, allowed.out).toBe(0);
    expect(allowed.report!.network_guard).toMatchObject({ status: "on", blocked: [] });
  }, 180_000);

  it("stops before the run when a written address leads to one it refuses, and says which", async () => {
    const { code, out, report } = await run("/moved");
    expect(code, out).toBe(1);
    expect(out).toContain(`the network guard refused http://${PRIVATE} (a private network address)`);
    expect(out).toContain(`PIXELCHECK_ALLOW_HOSTS=${PRIVATE}`);
    expect(report).toBeUndefined();
  }, 90_000);

  it("does not load a custom step's file unless told to", async () => {
    const mark = path.join(dir, "ran.txt");
    const handler = path.join(dir, "handler.mjs");
    fs.writeFileSync(handler, `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(mark)}, "ran"); export default async () => ({ status: "pass" });`);
    const step = `  - id: own\n    type: custom\n    handler: ${JSON.stringify(new URL(`file://${handler.replaceAll("\\", "/")}`).href)}\n`;
    const refused = await run("/plain", [], {}, step);
    expect(refused.code, refused.out).toBe(1);
    expect(refused.out).toContain("handler.mjs");
    expect(refused.out).toContain("--allow-custom-handlers");
    expect(fs.existsSync(mark)).toBe(false);
    const allowed = await run("/plain", ["--allow-custom-handlers"], {}, step);
    expect(allowed.code, allowed.out).toBe(0);
    expect(fs.existsSync(mark)).toBe(true);
  }, 180_000);

  it("with --guard, does not run where the guard cannot be used", async () => {
    const env = { HTTPS_PROXY: "socks5://127.0.0.1:9" };
    const { code, out } = await run("/plain", ["--guard", "--no-preflight"], env);
    expect(code, out).toBe(1);
    expect(out).toContain("The network guard cannot be used: HTTPS_PROXY names a socks5:// proxy");
    expect(hits).toEqual([]);
    const auto = await run("/plain", ["--no-preflight"], env);
    expect(auto.out).toContain("Pages were opened without the network guard: HTTPS_PROXY names a socks5:// proxy");
    expect(auto.report!.network_guard).toMatchObject({ status: "off" });
  }, 180_000);
});
