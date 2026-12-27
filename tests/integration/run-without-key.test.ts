/**
 * `pixelcheck run` without an API key, with the real command line
 * (dist/cli.js, so run `npm run build` first) and a real browser.
 *
 * A scenario of fixed steps needs no model. The command meant to let it run
 * without a key, and asked for one first all the same. It must also not ask
 * for consent, since it sends no page to anybody.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI = path.resolve("dist", "cli.js");

let dir: string;
let server: http.Server;
let port = 0;
const hits: string[] = [];

beforeAll(async () => {
  if (!fs.existsSync(CLI)) throw new Error(`Missing ${CLI}. Run \`npm run build\` before this test.`);
  server = http.createServer((req, res) => {
    hits.push(req.url!);
    res
      // The policy of a strict site: no script gets in through the page.
      .writeHead(200, { "content-type": "text/html", "content-security-policy": "default-src 'self'; script-src 'self'; require-trusted-types-for 'script'" })
      .end('<!doctype html><html lang="en"><title>App</title><main><h1>App</h1><h4>News</h4></main></html>');
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as net.AddressInfo).port;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-without-key-"));
  for (const folder of ["personas", "scenarios"]) fs.mkdirSync(path.join(dir, folder));
  fs.copyFileSync(path.resolve("personas", "uk-english-power-desktop.yaml"), path.join(dir, "personas", "uk.yaml"));
  fs.writeFileSync(path.join(dir, "config.yaml"), `project_name: no key\nbase_url: http://localhost:${port}\n`);
  scenario("fixed", "  - id: heading\n    type: assert_dom\n    selector: h1\n  - id: access\n    type: assert_a11y\n    standard: best-practice\n");
  scenario("functional", "  - id: heading\n    type: assert_dom\n    selector: h1\n    expected: { text_contains: App }\n");
  scenario("own-code", "  - id: mine\n    type: custom\n    handler: ./handlers/mine.mjs\n");
  scenario("own-code-plain", "  - id: mine\n    type: custom\n    handler: handlers/mine.mjs\n");
  fs.mkdirSync(path.join(dir, "scenarios", "handlers"));
  fs.writeFileSync(path.join(dir, "scenarios", "handlers", "mine.mjs"), 'export default async () => ({ status: "pass", output: { ran: "yes" } });\n');
  scenario("rated", "  - id: rate\n    type: assert_visual\n    instruction: rate the page\n");
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(dir, { recursive: true, force: true });
});

function scenario(id: string, steps: string): void {
  fs.writeFileSync(
    path.join(dir, "scenarios", `${id}.yaml`),
    `id: ${id}
name: The ${id} one
priority: P1
goal: open the page
applies_to:
  personas: [uk-english-power-desktop]
scoring_dimensions: [completion]
steps:
  - id: open
    type: visit
    url: http://localhost:${port}/${id}
${steps}`,
  );
}

async function run(...args: string[]): Promise<{ code: number | null; out: string; audits: string[] }> {
  hits.length = 0;
  const reports = fs.mkdtempSync(path.join(dir, "reports-"));
  const env: NodeJS.ProcessEnv = { ...process.env, PIXELCHECK_HOME: path.join(dir, "home"), NO_COLOR: "1", FORCE_COLOR: "0" };
  for (const name of Object.keys(env)) if (/^(ANTHROPIC_|AUDIT_AUTO_CONSENT$)/.test(name)) delete env[name];
  const child = spawn(process.execPath, [CLI, "run", "--project", dir, "-o", reports, "--no-pdf", "--no-baseline", ...args], {
    cwd: dir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (out += d));
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  const audits = fs
    .readdirSync(reports, { recursive: true, encoding: "utf8" })
    .filter((f) => path.basename(f) === "audit.json")
    .map((f) => path.join(reports, f));
  return { code, out, audits };
}

describe("pixelcheck run without an API key", () => {
  it("runs a scenario of fixed steps, for nothing, and asks for no consent", async () => {
    const { code, out, audits } = await run("--scenario", "fixed");
    // Not 1: it ran. Not 0: it has something to say.
    expect(code, out).toBe(2);
    const audit = JSON.parse(fs.readFileSync(audits[0]!, "utf8"));
    expect(audit.results).toMatchObject([{ scenario_id: "fixed", status: "pass_with_issues" }]);
    // The heading that skips two levels: axe ran, and found it.
    expect(JSON.stringify(audit.results[0].issues)).toMatch(/heading/i);
    expect(audit.summary.total_cost_usd).toBe(0);
    expect(fs.existsSync(path.join(dir, "home", "consent.json"))).toBe(false);
  }, 90_000);

  it("exits 0 when every step of a functional scenario passed, though nothing gave a score", async () => {
    const { code, out } = await run("--scenario", "functional");
    expect(code, out).toBe(0);
    expect(out).not.toContain("not evaluated");
  }, 90_000);

  it("exits 1 when the budget left units out, though every unit that ran passed", async () => {
    const both = ["--scenario", "functional", "--scenario", "own-code", "--allow-custom-handlers"];
    const cut = await run(...both, "--budget", "0", "-j", "1");
    expect(cut.code, cut.out).toBe(1);
    expect(cut.out).toContain("PASS 1  WARN 0  FAIL 0");
    expect(cut.out).toContain("1 of 2 planned unit(s) did not run. The budget of $0 was spent, so no new unit started. Raise --budget");
    const whole = await run(...both);
    expect(whole.code, whole.out).toBe(0);
    expect(whole.out).not.toContain("did not run");
  }, 120_000);

  it("does not call --min-score met when nothing gives a score", async () => {
    const { code, out } = await run("--scenario", "functional", "--min-score", "7");
    expect(code, out).toBe(3);
    expect(out).toContain("No scenario of this run gives a score");
  }, 90_000);

  it("finds the file of a custom step from the scenario's folder", async () => {
    for (const id of ["own-code", "own-code-plain"]) {
      const refused = await run("--scenario", id);
      expect(refused.code, refused.out).toBe(1);
      expect(refused.out).toContain("--allow-custom-handlers");
      const { code, out, audits } = await run("--scenario", id, "--allow-custom-handlers");
      expect(code, out).toBe(0);
      expect(JSON.stringify(JSON.parse(fs.readFileSync(audits[0]!, "utf8")).results[0].steps)).toContain('"ran":"yes"');
    }
  }, 120_000);

  it("stops before it opens anything when a step needs a model, and says which", async () => {
    const { code, out, audits } = await run();
    expect(code, out).toBe(1);
    expect(out).toContain('needs a model for "The rated one" (assert_visual)');
    expect(out).not.toContain("The fixed one");
    expect(out).toContain("audit_url");
    expect(audits).toEqual([]);
    expect(hits).toEqual([]);
  }, 60_000);

  it("lists what a dry run would do, whatever its steps", async () => {
    const { code, out } = await run("--dry-run");
    expect(code, out).toBe(0);
    expect(out).toContain("rated × uk-english-power-desktop");
    expect(out).toContain("fixed × uk-english-power-desktop");
  }, 60_000);
});
