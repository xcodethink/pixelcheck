/**
 * `pixelcheck record` with Playwright's real recorder, and then the test it
 * saved with the real runner. The recorder's windows are not shown here:
 * its browser is started without one, with a debugging port, through which
 * this test clicks and types as a person would.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { playwrightRecorder, recordCommand } from "../../src/commands/record.js";
import { resolveHeadlessShell } from "../../src/core/browser-install.js";
import { runTests } from "../../src/core/test-runner/run.js";
import { waitUntil } from "../helpers/real-server.js";

/** All made up. The password has characters that each form of encoding, and each kind of quote, changes. */
const PASSWORD = "it's \"pass/word\" `${x}` \\+1=é";
const EMAIL = "alice@example.com";
const LINK = "example-reset-link-0001";

const LOGIN = `<h1>Sign in</h1><form method="post" action="/session"><label>Email <input name="email"></label>
<label>Password <input name="password" type="password"></label><input id="field2" name="again" type="password">
<label>Your note <textarea name="note"></textarea></label><label><input type="checkbox" name="stay">Stay signed in</label>
<label>Country <select name="country"><option value="de">Germany</option><option value="fr">France</option></select></label><button>Sign in</button></form>`;

let site: http.Server;
let origin: string;
let work: string;
let project: string;
let log: string;
let sent: string[];
let said: string[];

beforeAll(async () => {
  site = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://x");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (pathname === "/session") {
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf-8")));
      sent.push(JSON.stringify(form));
      return void res.writeHead(303, { location: form.password === PASSWORD ? "/dashboard" : "/login" }).end();
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(pathname === "/dashboard" ? `<h1>Dashboard</h1><p>Signed in as ${EMAIL}</p><a href="/help" target="_blank">Help</a>` : pathname === "/help" ? `<h1>Help</h1><button>Close</button>` : LOGIN);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pixelcheck-record-")));
  project = path.join(work, "project");
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  log = path.join(work, "browsers");
  // Notes each browser's process and profile, then becomes it.
  fs.writeFileSync(
    path.join(work, "browser.sh"),
    `#!/bin/sh\nfor a in "$@"; do case "$a" in --user-data-dir=*) echo "$$ \${a#--user-data-dir=}" >> "$BROWSER_LOG";; esac; done\nprintf '%s' "\${ADMIN_COOKIE-none}" > "$BROWSER_LOG.env"\nexec "$BROWSER" --remote-debugging-port=0 "$@"\n`,
    { mode: 0o755 },
  );
});

afterAll(async () => {
  site.closeAllConnections();
  await new Promise<void>((r) => site.close(() => r()));
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

beforeEach(() => {
  sent = [];
  said = [];
  fs.writeFileSync(log, "");
  vi.stubEnv("PIXELCHECK_HOME", path.join(work, "home"));
  vi.stubEnv("PWTEST_CLI_HEADLESS", "1");
  vi.stubEnv("PWTEST_CLI_EXECUTABLE_PATH", path.join(work, "browser.sh"));
  vi.stubEnv("BROWSER", resolveHeadlessShell()!.executablePath);
  vi.stubEnv("BROWSER_LOG", log);
  // PixelCheck's own secret: no page someone records on needs it.
  vi.stubEnv("ADMIN_COOKIE", "admin=example");
  vi.spyOn(process, "cwd").mockReturnValue(project);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const browsers = (): Array<{ pid: number; profile: string }> =>
  fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).map((line) => ({ pid: Number(line.split(" ")[0]), profile: line.slice(line.indexOf(" ") + 1) }));

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The page being recorded, once the recorder has it open. */
async function recordedPage(): Promise<{ browser: Browser; page: Page }> {
  for (let i = 0; i < 150; i++) {
    for (const { profile } of browsers()) {
      const file = path.join(profile, "DevToolsActivePort");
      const port = fs.existsSync(file) ? fs.readFileSync(file, "utf-8").split("\n")[0] : "";
      if (!port) continue;
      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith(origin));
      // The recorder's script draws this over the page once it listens.
      if (page && (await page.locator("x-pw-glass").count()) > 0) return { browser, page };
      await browser.close();
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("the recorder opened no page");
}

const record = (file: string, opts: { keepValues?: boolean } = {}): Promise<number> =>
  recordCommand(`${origin}/reset?token=${LINK}`, { output: file, ...opts }, { out: (l) => said.push(l), err: (l) => said.push(l) }, { ...playwrightRecorder(), missing: null });

/** `value` as it is, and as it reads in an address, in Base64 and in JSON. */
function forms(value: string): string[] {
  const base64 = [0, 1, 2].map((n) => Buffer.from("x".repeat(n) + value).toString("base64").replace(/=+$/, "").slice(n === 0 ? 0 : 4, -2));
  return [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1), ...base64];
}

async function signIn(page: Page): Promise<void> {
  await page.getByLabel("Email").click();
  await page.keyboard.type(EMAIL);
  await page.keyboard.press("Tab");
  await page.keyboard.type(PASSWORD);
  await page.locator("#field2").click();
  await page.keyboard.type("example-second-1");
  await page.getByLabel("Your note").click();
  await page.keyboard.type("one");
  await page.keyboard.press("Enter");
  await page.keyboard.type("two");
  await page.getByLabel("Stay signed in").click();
  await page.getByLabel("Country").selectOption("fr");
  await page.getByRole("button").click();
  await page.waitForURL("**/dashboard");
  await page.getByText("Signed in as").click();
  const [help] = await Promise.all([page.context().waitForEvent("page"), page.getByRole("link").click()]);
  await help.waitForLoadState();
  // The recorder writes its file a quarter of a second after the last step.
  await new Promise((r) => setTimeout(r, 700));
  await help.close();
}

describe.skipIf(process.platform === "win32")("pixelcheck record", () => {
  it("saves what was done, without what was typed, as a test that does it again", async () => {
    const ended = record("tests/e2e/login.spec.ts");
    const { page } = await recordedPage();
    await signIn(page);
    await page.close().catch(() => undefined);
    expect(await ended).toBe(0);

    const code = fs.readFileSync(path.join(project, "tests/e2e/login.spec.ts"), "utf-8");
    const all = [code, ...said].join("\n");
    for (const secret of [PASSWORD, EMAIL, LINK, "example-second-1"]) for (const form of forms(secret)) expect(all).not.toContain(form);
    expect(code).toContain('waitForEvent("popup")');
    const names = [...code.matchAll(/process\.env\.(\w+)/g)].map((m) => m[1]!);
    expect(new Set(names)).toEqual(new Set(["TEST_TOKEN", "TEST_EMAIL", "TEST_PASSWORD", "TEST_FIELD2", "TEST_YOUR_NOTE", "TEST_COUNTRY_GERMANY_FRANCE"]));
    for (const name of names) expect(said.join("\n")).toContain(`- ${name}: `);

    expect(fs.readFileSync(`${log}.env`, "utf-8")).toBe("none");
    await waitUntil(5_000, () => browsers().every(({ pid }) => !isRunning(pid)), "the recorder's browsers are still running");

    const values = { TEST_TOKEN: LINK, TEST_EMAIL: EMAIL, TEST_PASSWORD: PASSWORD, TEST_FIELD2: "example-second-1", TEST_YOUR_NOTE: "one\ntwo", TEST_COUNTRY_GERMANY_FRANCE: "fr" };
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    const again = await runTests({ projectDir: project, files: ["tests/e2e/login.spec.ts"], output: "file", retries: 0 });
    expect(again).toMatchObject({ status: "passed", passed: 1 });
    expect(sent).toHaveLength(2);
    expect(JSON.parse(sent[1]!)).toEqual(JSON.parse(sent[0]!));
  });

  it("keeps ordinary values with --keep-values, and no secret", async () => {
    const ended = record("tests/e2e/kept.spec.ts", { keepValues: true });
    const { page } = await recordedPage();
    await signIn(page);
    await page.close().catch(() => undefined);
    expect(await ended).toBe(0);
    const code = fs.readFileSync(path.join(project, "tests/e2e/kept.spec.ts"), "utf-8");
    expect(code).toContain(`.fill("${EMAIL}")`);
    expect(code).toContain('.selectOption("fr")');
    for (const secret of [PASSWORD, LINK, "example-second-1"]) for (const form of forms(secret)) expect([code, ...said].join("\n")).not.toContain(form);
  });

  it("ends the recorder and saves nothing when it is stopped", async () => {
    const ended = record("tests/e2e/stopped.spec.ts");
    const { page } = await recordedPage();
    await page.getByLabel("Email").click();
    await page.keyboard.type(EMAIL);
    process.emit("SIGINT");
    expect(await ended).toBe(130);
    expect(fs.existsSync(path.join(project, "tests/e2e/stopped.spec.ts"))).toBe(false);
    expect(browsers().length).toBeGreaterThan(0);
    expect(browsers().filter(({ pid }) => isRunning(pid))).toEqual([]);
  });

  it("says why when the page cannot be opened", async () => {
    const port = await new Promise<number>((resolve) => {
      const closed = http.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = closed.address() as AddressInfo;
        closed.close(() => resolve(free));
      });
    });
    const code = await recordCommand(`http://127.0.0.1:${port}/`, { output: "tests/e2e/none.spec.ts" }, { out: () => undefined, err: (l) => said.push(l) }, { ...playwrightRecorder(), missing: null });
    expect(code).toBe(2);
    expect(said.join()).toMatch(/Nothing was recorded.*ERR_CONNECTION_REFUSED/);
  });
});
