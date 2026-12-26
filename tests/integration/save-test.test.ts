/**
 * `act` with `save_test`, through the real MCP server (dist/, so
 * `npm run build` first) with real Chromium, and then the tests it wrote
 * with the real Playwright runner: each must pass as it was written, and
 * fail once the page it is about is broken.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { act } from "../../src/core/primitives/act.js";
import { runTests, type TestRun } from "../../src/core/test-runner/run.js";
import { startRealServer, type RealServer, type Reply } from "../helpers/real-server.js";

/** All made up. The password has characters that each form of encoding changes. */
const PASSWORD = 'example "pass/word"+1=é';
const CARD = "4242 4242 4242 4242";
const LINK = "example-reset-link-0001";
const FROM_ENV = "example-from-env-0001";

const page = (title: string, body: string): string => `<!doctype html><html lang="en"><title>${title}</title><h1>${title}</h1>${body}</html>`;

/** Set to give the last page of every flow a wrong heading. */
let broken = false;
let orders = 1000;
let sent: string[] = [];

const LOGIN = `<form method="post" action="/session"><label>Email <input id="email" name="email"></label>
<label>Password <input id="password" name="password" type="password"></label><button id="submit">Sign in</button></form>`;
const SEARCH = `<form action="/results"><input id="q" name="q" placeholder="Search"></form>`;
const SHOP = `<p id="stock">…</p><form method="post" action="/order"><select id="size" name="size"><option value="s">Small</option><option value="l">Large</option></select>
<input id="card" name="number" aria-label="Number"><div id="more">More</div><p id="info" hidden>Free delivery</p>
<button class="buy">Buy</button><button class="buy" type="button">Buy as a gift</button></form>
<script>fetch("/api/stock").then((r) => r.json()).then((s) => { document.getElementById("stock").textContent = s.left + " left"; });
document.getElementById("more").onmouseenter = () => { document.getElementById("info").hidden = false; };</script>`;
const UPLOAD = `<button id="choose">Choose a file</button><input id="file" type="file" hidden><p id="name"></p>
<div id="card" draggable="true">Card</div><div id="done" style="height:80px;border:1px solid">Drop here</div><p id="moved"></p>
<script>const f = document.getElementById("file"); document.getElementById("choose").onclick = () => f.click();
f.onchange = async () => { document.getElementById("name").textContent = f.files[0].name + ": " + (await f.files[0].text()); };
const d = document.getElementById("done"); d.ondragover = (e) => e.preventDefault(); d.ondrop = () => { document.getElementById("moved").textContent = "Moved"; document.querySelector("h1").textContent = "Filed"; };</script>`;
const NOTES = `<button id="delete">Delete</button><button id="rename">Rename</button><p id="log"></p><a id="help" href="/help" target="_blank">Help</a>
<script>const log = (t) => { document.getElementById("log").textContent += t + ";"; };
document.getElementById("delete").onclick = () => log(confirm("Delete it?") ? "deleted" : "kept");
document.getElementById("rename").onclick = () => log("named " + prompt("New name?", "old"));</script>`;
const TYPED = `<textarea id="text"></textarea><button id="send" onclick="fetch('/typed', { method: 'POST', body: document.getElementById('text').value }).then(() => { document.querySelector('h1').textContent = 'Sent'; })">Send</button>`;

/** Fields that only their label, their autocomplete or the page around them tells to be secret. */
const CODES = `<label>Verification code <input id="x1"></label><label for="x2">Town</label><input id="x2"><input id="x3" autocomplete="one-time-code">
<iframe srcdoc="<input id='x4' autofocus>"></iframe>`;

let site: http.Server;
let origin: string;
let work: string;
let project: string;
let server: RealServer;

async function bodyOf(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

async function answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const { pathname, searchParams } = new URL(req.url ?? "/", "http://x");
  const show = (title: string, body = ""): void => void res.setHeader("content-type", "text/html; charset=utf-8").end(page(title, body));
  const last = (title: string): void => show(broken ? "Something went wrong" : title, `<p id="there">There</p>`);
  const go = (to: string): void => void res.writeHead(303, { location: to }).end();
  if (pathname === "/login") return show("Sign in", LOGIN);
  if (pathname === "/session") {
    const right = new URLSearchParams(await bodyOf(req)).get("password") === PASSWORD;
    if (right) res.setHeader("set-cookie", "signed_in=1; Path=/");
    return go(right ? "/dashboard?welcome=1" : "/login");
  }
  if (pathname === "/dashboard") return /signed_in=1/.test(req.headers.cookie ?? "") ? last("Dashboard") : go("/login");
  if (pathname === "/search") return show("Search", SEARCH);
  if (pathname === "/results") return last(`Results for “${searchParams.get("q")}”`);
  if (pathname === "/shop") return show("Shop", SHOP);
  if (pathname === "/api/stock") return void res.writeHead(500).end();
  if (pathname === "/order") {
    const order = new URLSearchParams(await bodyOf(req));
    return order.get("number") === CARD && order.get("size") === "l" ? go(`/orders/${++orders}`) : go("/shop");
  }
  if (pathname.startsWith("/orders/")) return last(`Order ${pathname.slice(8)} placed`);
  if (pathname === "/files") return show("Files", broken ? UPLOAD.replace('"Filed"', '"Lost"') : UPLOAD);
  if (pathname === "/notes") return show("Notes", NOTES);
  if (pathname === "/help") return last("Help");
  if (pathname.startsWith("/reset/")) return pathname.endsWith(`/${LINK}`) ? show("Choose a new password", LOGIN) : show("This link is no longer good");
  if (pathname === "/codes") return show("Codes", CODES);
  if (pathname === "/type") return show("Type", TYPED);
  if (pathname === "/typed") {
    sent.push(await bodyOf(req));
    return void res.end();
  }
  res.writeHead(404).end();
}

beforeAll(async () => {
  site = http.createServer((req, res) => void answer(req, res));
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-save-test-")));
  project = path.join(work, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  fs.writeFileSync(path.join(project, "note.txt"), "hello");
  fs.writeFileSync(path.join(project, ".env"), `SHOP_API_TOKEN=${FROM_ENV}\n`);
  server = await startRealServer(path.join(work, "home"), {}, project);
});

afterAll(async () => {
  await server?.close();
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => {
  broken = false;
  sent = [];
  vi.stubEnv("PIXELCHECK_HOME", path.join(work, "home"));
});
afterEach(() => void vi.unstubAllEnvs());

const save = (file: string, args: Record<string, unknown>): Promise<Reply> => server.call("act", { ...args, save_test: { file, ...((args.save_test as object) ?? {}) } });
const code = (file: string): string => fs.readFileSync(path.join(project, file), "utf-8");
const run = (...files: string[]): Promise<TestRun> => runTests({ projectDir: project, files, output: "file", retries: 0 });
const said = (reply: Reply): string => reply.texts.slice(1).find((t) => /was saved|was not saved/.test(t)) ?? "";

/** `value` as it is, and as it reads in an address, in Base64 and in JSON. */
function forms(value: string): string[] {
  const base64 = [0, 1, 2].map((n) => Buffer.from("x".repeat(n) + value).toString("base64").replace(/=+$/, "").slice(n === 0 ? 0 : 4, -2));
  return [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), ...base64];
}

/** What the published schema finds wrong with a result. */
function problems(result: unknown): unknown {
  const ajv = new Ajv({ strict: false });
  addFormats(ajv);
  const check = ajv.compile(JSON.parse(fs.readFileSync(new URL("../../docs/schemas/act-result.schema.json", import.meta.url), "utf-8")));
  return check(result) ? undefined : check.errors;
}

/** The five flows. */
const FLOWS: Record<string, () => Record<string, unknown>> = {
  "login.spec.ts": () => ({
    url: `${origin}/login`,
    steps: [
      { type: "fill", selector: "#email", value: "qa@example.com" },
      { type: "fill", selector: "#password", value: PASSWORD },
      { type: "click", selector: "#submit" },
    ],
  }),
  "search.spec.ts": () => ({
    url: `${origin}/search`,
    locale: "vi-VN",
    viewport_width: 390,
    viewport_height: 844,
    steps: [
      { type: "fill", selector: "#q", value: "giày 42" },
      { type: "press", selector: "#q", key: "Enter" },
      { type: "wait_for", selector: "#there" },
      { type: "back" },
      { type: "goto", url: `${origin}/results?q=giày 42` },
      { type: "scroll", to_bottom: true },
      { type: "screenshot", label: "results" },
    ],
  }),
  "order.spec.ts": () => ({
    url: `${origin}/shop`,
    mocks: [{ url: "**/api/stock", json: { left: 7 } }],
    steps: [
      { type: "wait_for", selector: "text=7 left" },
      { type: "select", selector: "#size", label: "Large" },
      { type: "hover", selector: "#more" },
      { type: "wait_for", selector: "#info" },
      { type: "fill", selector: "#card", value: CARD },
      { type: "click", selector: ".buy" },
    ],
  }),
  "upload.spec.ts": () => ({
    url: `${origin}/files`,
    steps: [
      { type: "upload", selector: "#choose", files: ["note.txt"] },
      { type: "wait_for", selector: "text=note.txt: hello" },
      { type: "upload", selector: "#file", files: ["note.txt"] },
      { type: "drag", from: "#card", to: "#done" },
      { type: "wait_for", selector: "text=Moved" },
    ],
  }),
  "dialog-and-tab.spec.ts": () => ({
    url: `${origin}/notes`,
    steps: [
      { type: "click", selector: "#delete", on_dialog: "accept" },
      { type: "click", selector: "#delete" },
      { type: "click", selector: "#rename", on_dialog: "accept", prompt_text: "new" },
      { type: "click", selector: "#rename", on_dialog: "accept" },
      { type: "wait_for", selector: "text=deleted;kept;named new;named old;" },
      { type: "click", selector: "#help" },
      { type: "tab", do: "switch", index: 1 },
      { type: "wait_for", selector: "#there" },
      { type: "tab", do: "close" },
      { type: "click", selector: "#help" },
      { type: "tab", do: "switch", index: 1 },
    ],
  }),
};
const FILES = Object.keys(FLOWS).map((f) => `tests/e2e/${f}`);

describe("the saved tests", () => {
  it("of five flows work once more without a change, and go red when the last page breaks", async () => {
    for (const file of FILES) {
      const reply = await save(file, FLOWS[path.basename(file)]!());
      expect(reply.json.steps.filter((s: { status: string }) => s.status !== "ok")).toEqual([]);
      expect(reply.json.saved_test, said(reply)).toMatchObject({ saved: true, file });
      expect(said(reply)).toContain(file);
      expect(problems(reply.json)).toBeUndefined();
    }
    vi.stubEnv("TEST_PASSWORD", PASSWORD);
    vi.stubEnv("TEST_CARD", CARD);
    const written = FILES.map(code);
    const first = await run(...FILES);
    expect(first.failures).toEqual([]);
    expect(first).toMatchObject({ status: "passed", passed: 5, failed: 0, skipped: 0 });
    expect(FILES.map(code)).toEqual(written);

    broken = true;
    const second = await run(...FILES);
    expect(second).toMatchObject({ passed: 0, failed: 5 });
    expect(second.failures.map((f) => f.error).filter((e) => !/toBeVisible/.test(e))).toEqual([]);
  });

  it("hold no password, card number or token, in any form, and the reply says what to set", async () => {
    const reply = await save("tests/reset.spec.ts", {
      url: `${origin}/reset/${LINK}`,
      steps: [
        { type: "fill", selector: "#password", value: PASSWORD },
        { type: "goto", url: `${origin}/login?access_token=${LINK}` },
      ],
    });
    const all = [...FILES, "tests/reset.spec.ts"].map(code).join("\n");
    for (const secret of [PASSWORD, CARD, LINK]) for (const form of forms(secret)) expect(all).not.toContain(form);
    expect(reply.json.saved_test.env.map((v: { name: string }) => v.name)).toEqual(["TEST_RESET_TOKEN", "TEST_PASSWORD"]);
    for (const secret of [PASSWORD, LINK]) for (const form of forms(secret)) expect(said(reply) + JSON.stringify(reply.json.saved_test)).not.toContain(form);

    vi.stubEnv("TEST_RESET_TOKEN", LINK);
    vi.stubEnv("TEST_PASSWORD", PASSWORD);
    expect(await run("tests/reset.spec.ts")).toMatchObject({ status: "passed", passed: 1 });
  });

  it("hold no code either, whether it was typed at once or key by key", async () => {
    const press = (key: string, selector?: string): object => ({ type: "press", key, ...(selector ? { selector } : {}) });
    const reply = await save("tests/codes.spec.ts", {
      url: `${origin}/codes`,
      steps: [
        { type: "fill", selector: "#x1", value: "880131" },
        { type: "fill", selector: "#x2", value: "Hue" },
        press("5", "#x3"),
        press("6"),
        press("Tab"),
        { type: "click", selector: "iframe" },
        press("7"),
        { type: "click", selector: "h1" },
        press("j"),
      ],
    });
    expect(reply.json.saved_test).toMatchObject({ saved: true });
    const lines = code("tests/codes.spec.ts").split("\n").filter((l) => /fill|press/.test(l)).map((l) => l.trim());
    expect(lines).toEqual([
      'await page.locator("#x1").fill(process.env.TEST_X1 ?? "");',
      'await page.locator("#x2").fill("Hue");',
      'await page.locator("#x3").press(process.env.TEST_X3 ?? "");',
      'await page.keyboard.press(process.env.TEST_KEY ?? "");',
      'await page.keyboard.press("Tab");',
      'await page.keyboard.press(process.env.TEST_KEY_2 ?? "");',
      'await page.keyboard.press("j");',
    ]);
  });

  it("type any text as it was given", async () => {
    const text = "\"double\" 'single' `tick` ${process.exit(1)} \\ </script> */\nsecond line\u2028third \u65e5\u672c 🚀";
    const reply = await save("tests/typed.spec.ts", {
      url: `${origin}/type`,
      save_test: { name: "types `${1}` \"it\"" },
      steps: [{ type: "fill", selector: "#text", value: text }, { type: "click", selector: "#send" }, { type: "wait_for", selector: "text=Sent" }],
    });
    expect(reply.json.saved_test).toEqual({ saved: true, file: "tests/typed.spec.ts" });
    expect((await run("tests/typed.spec.ts")).failures).toEqual([]);
    expect(sent).toEqual([text, text]);
  });

  it("with a step in plain words are not run, so they cannot pass", async () => {
    vi.spyOn(process, "cwd").mockReturnValue(project);
    const result = await act({
      url: `${origin}/notes`,
      steps: [{ type: "note", goal: "Is there a button?" }, { type: "click", selector: "#delete" }],
      saveTest: { file: "tests/words.spec.ts" },
      artifactsRoot: path.join(work, "acts"),
      _callVision: async () => ({ text: "Yes.", costUsd: 0 }) as never,
    });
    vi.restoreAllMocks();
    expect(result.saved_test).toMatchObject({ saved: true, fixme: [expect.stringContaining("steps[0]")] });
    expect(code("tests/words.spec.ts")).toContain('test.fixme("words"');
    expect(await run("tests/words.spec.ts")).toMatchObject({ passed: 0, failed: 0, skipped: 1 });
  });
});

describe("no test is written", () => {
  const there = (file: string): boolean => fs.existsSync(path.join(project, file));

  it("when a step failed, also one the call went on after", async () => {
    for (const stop_on_error of [true, false]) {
      const reply = await save("tests/failed.spec.ts", {
        url: `${origin}/notes`,
        stop_on_error,
        steps: [{ type: "click", selector: "#nothing", timeout_ms: 300 }, { type: "click", selector: "#delete" }],
      });
      expect(reply.json.saved_test).toMatchObject({ saved: false, reason: expect.stringContaining("steps[0] (click)") });
      expect(said(reply)).toContain("The test was not saved");
      expect(there("tests/failed.spec.ts")).toBe(false);
    }
  });

  it("when a secret of the project is in a place that no variable can take", async () => {
    const reply = await save("tests/leak.spec.ts", { url: `${origin}/notes`, steps: [], save_test: { name: `uses ${FROM_ENV}` } });
    expect(reply.json.saved_test).toMatchObject({ saved: false, reason: expect.stringContaining("the test's name") });
    expect(said(reply) + JSON.stringify(reply.json.saved_test)).not.toContain(FROM_ENV);
    expect(there("tests/leak.spec.ts")).toBe(false);
  });

  it("over a file that is there, or outside the project, and then nothing is run", async () => {
    fs.writeFileSync(path.join(project, "mine.spec.ts"), "mine");
    const args = { url: `${origin}/typed`, steps: [] };
    for (const [file, why] of [["mine.spec.ts", /already there/], ["../out.spec.ts", /not in/], ["mine.ts", /\.spec\.ts/]] as const) {
      const reply = await save(file, args);
      expect(reply.isError).toBe(true);
      expect(reply.texts.join()).toMatch(why);
    }
    expect(sent).toEqual([]);
    expect(code("mine.spec.ts")).toBe("mine");
    const replaced = await save("mine.spec.ts", { url: `${origin}/help`, steps: [], save_test: { overwrite: true } });
    expect(replaced.json.saved_test).toEqual({ saved: true, file: "mine.spec.ts" });
    expect(code("mine.spec.ts")).toContain("/help");
  });
});

describe("in a session", () => {
  it("only a call that opens its own first page can be saved", async () => {
    await server.call("act", { session: "walk", url: `${origin}/login`, steps: [{ type: "fill", selector: "#email", value: "a" }] });
    const refused = await save("tests/walk.spec.ts", { session: "walk", steps: [{ type: "click", selector: "#submit" }] });
    expect(refused.isError).toBe(true);
    expect(refused.texts.join()).toMatch(/whole flow again/);

    const reply = await save("tests/walk.spec.ts", { session: "walk", steps: [{ type: "goto", url: `${origin}/search` }] });
    expect(reply.json.saved_test).toEqual({ saved: true, file: "tests/walk.spec.ts" });
    expect(said(reply)).toMatch(/empty browser/);
    expect(code("tests/walk.spec.ts")).not.toContain("/login");
    expect(await run("tests/walk.spec.ts")).toMatchObject({ status: "passed", passed: 1 });
    await server.call("close_session", { session: "walk" });
  });

  it("the test has the rules, the size and the language the session had from before", async () => {
    await server.call("act", { session: "set", locale: "vi-VN", viewport_width: 500, viewport_height: 600, url: `${origin}/shop`, mocks: [{ url: "**/api/stock", json: { left: 3 } }], steps: [] });
    const reply = await save("tests/set.spec.ts", { session: "set", url: `${origin}/shop`, steps: [{ type: "wait_for", selector: "text=3 left" }] });
    expect(reply.json.saved_test).toMatchObject({ saved: true });
    expect(code("tests/set.spec.ts")).toMatch(/viewport: \{ width: 500, height: 600 \},\n {2}locale: "vi-VN",\n {2}serviceWorkers: "block",/);
    expect(await run("tests/set.spec.ts")).toMatchObject({ status: "passed", passed: 1 });
    await server.call("close_session", { session: "set" });
  });
});
