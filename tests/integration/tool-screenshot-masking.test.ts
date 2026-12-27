/**
 * `see` and `act` mask sensitive fields in their screenshots, as audits do.
 *
 * They took their screenshots straight from the page, so a token typed or
 * prefilled in a field was in the saved image and in the image sent to the
 * model, while the page summary of the same call showed it as redacted.
 *
 * The page here reports, at the moment PixelCheck marks a field for
 * masking, the values its fields hold, and again once the mark is gone, by
 * requesting /seen on the test server. Masking marks each field it masks
 * and removes the mark when it puts the value back. `auth_code` is masked
 * in the page summary; screenshots now use the same list of names.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

import { see } from "../../src/core/primitives/see.js";
import { act } from "../../src/core/primitives/act.js";
import { screenshotMasked } from "../../src/core/masked-screenshot.js";
import { extractDomSummary, SECRET_FIELD_MARKER } from "../../src/agent/dom-summary.js";

const PAGE = `<!doctype html><title>Sign in</title>
<form>
  <input name="session_token" id="tok" value="tok-abc123-SECRET">
  <input type="password" id="pw" value="hunter2-REAL">
  <input name="api-key" id="key" value="key-9f8e7d">
  <input name="auth_code" id="code" value="code-55aa">
  <input name="username" id="user" value="alice@example.test">
</form>
<script>
  const report = (when) => {
    const vals = ["tok", "pw", "key", "code", "user"].map((id) => document.getElementById(id).value);
    new Image().src = "/seen?when=" + when + "&v=" + encodeURIComponent(JSON.stringify(vals));
  };
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.attributeName !== "data-pixelcheck-redacted") continue;
      report(r.target.hasAttribute("data-pixelcheck-redacted") ? "masked" : "restored");
      return;
    }
  }).observe(document.body, { attributes: true, subtree: true, attributeFilter: ["data-pixelcheck-redacted"] });
</script>`;

// A file input whose name matches the list, holding a file, comes first:
// setting it to the mask throws, which used to leave every field after it
// unmasked. `cc_number` and `userPin` were masked in screenshots before the
// list was shared with the page summary; "shipping" only contains "pin".
const NAMES_PAGE = `<!doctype html><title>Pay</title>
<form>
  <input type="file" name="passport_scan" id="file">
  <input name="cc_number" id="cc" value="4111111111111111">
  <input name="userPin" id="pin" value="2468">
  <input name="shipping_city" id="city" value="Springfield">
</form>`;

// Fields in closed shadow roots, which the page's scripts cannot get into from outside: in a component, in one inside
// another, in an open one inside a closed one, and in frames of the same and of another site. The page keeps the roots, to say what is in the fields.
const CLOSED_PAGE = `<!doctype html><title>Components</title><input type="password" id="open" value="open-REAL"><a-host></a-host>
<script>
  window.roots = [];
  const root = (host, mode, html) => {
    const r = host.attachShadow({ mode });
    r.innerHTML = html;
    window.roots.push(r);
    return r;
  };
  const outer = root(document.querySelector("a-host"), "closed", '<input type="password" value="hunter2-REAL"><input name="city" value="Springfield"><b-host></b-host><c-host></c-host>');
  root(outer.querySelector("b-host"), "closed", '<textarea name="api-key">key-9f8e7d</textarea>');
  root(outer.querySelector("c-host"), "open", '<input name="otp" value="code-55aa">');
  if (window === top) for (const host of ["127.0.0.1", "localhost"]) document.body.append(Object.assign(document.createElement("iframe"), { src: "//" + host + ":" + location.port + "/closed" }));
</script>`;

const ORIGINAL = ["tok-abc123-SECRET", "hunter2-REAL", "key-9f8e7d", "code-55aa", "alice@example.test"];
const MASKED = ["********", "********", "********", "********", "alice@example.test"];

const PAGES: Record<string, string> = { "/names": NAMES_PAGE, "/closed": CLOSED_PAGE };

let server: http.Server;
let base: string;
let workspace: string;
let seen: Array<{ when: string; values: string[] }> = [];

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "tool-screenshot-masking-"));
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname === "/seen") {
      seen.push({ when: u.searchParams.get("when") ?? "", values: JSON.parse(u.searchParams.get("v") ?? "[]") });
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGES[u.pathname] ?? PAGE);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
});

/** Wait until the page's reports have reached the server. */
async function reports(n: number): Promise<Array<{ when: string; values: string[] }>> {
  const until = Date.now() + 5_000;
  while (seen.length < n && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  return seen;
}

describe("screenshots of the one-call tools mask sensitive fields", () => {
  it("see: the fields are masked while the screenshot is taken", async () => {
    const r = await see({ url: `${base}/form`, artifactsRoot: workspace, timeoutMs: 15_000 });
    expect(r.status).toBe("ok");
    const got = await reports(1);
    expect(got[0]).toEqual({ when: "masked", values: MASKED });
  }, 30_000);

  it("act: a screenshot step masks them and puts them back for the steps after it", async () => {
    const r = await act({
      url: `${base}/form`,
      steps: [{ type: "screenshot" }, { type: "fill", selector: "#user", value: "bob@example.test" }],
      artifactsRoot: workspace,
      timeoutMs: 15_000,
    });
    expect(r.status).toBe("ok");
    const got = await reports(2);
    expect(got[0]).toEqual({ when: "masked", values: MASKED });
    expect(got[1]).toEqual({ when: "restored", values: ORIGINAL });
  }, 30_000);
});

describe("screenshotMasked", () => {
  let browser: Browser;

  beforeAll(async () => {
    // A frame of another site then has a process of its own, as in a person's browser.
    browser = await chromium.launch({ headless: true, args: ["--site-per-process"] });
  }, 60_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
  });

  it("masks the fields for the screenshot only", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${base}/form`);
      const shot = page.screenshot.bind(page);
      let during: string[] = [];
      page.screenshot = (async (o?: Parameters<typeof shot>[0]) => {
        during = await page.$$eval("input", (els) => els.map((e) => (e as HTMLInputElement).value));
        return shot(o);
      }) as typeof page.screenshot;
      const buf = await screenshotMasked(page, { type: "png" });
      expect(buf.length).toBeGreaterThan(0);
      expect(during).toEqual(MASKED);
      expect(await page.$$eval("input", (els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(ORIGINAL);
    } finally {
      await page.close();
    }
  }, 30_000);

  it("masks fields in closed shadow roots, and puts them back, also in a frame that has been to another site since", async () => {
    const page = await browser.newPage();
    const values = () =>
      Promise.all(
        page.frames().map((frame) =>
          frame.evaluate(() => (window as unknown as { roots: ShadowRoot[] }).roots.flatMap((r) => Array.from(r.querySelectorAll("input, textarea"), (e) => (e as HTMLInputElement).value))),
        ),
      );
    try {
      await page.goto(`${base}/closed`);
      const before = [["hunter2-REAL", "Springfield", "key-9f8e7d", "code-55aa"]];
      const shot = page.screenshot.bind(page);
      let during: string[][] = [];
      page.screenshot = (async (o?: Parameters<typeof shot>[0]) => {
        during = await values();
        return shot(o);
      }) as typeof page.screenshot;
      const masked = [["********", "Springfield", "********", "********"]];
      for (const again of [false, true]) {
        if (again) {
          // In the site of the page around it the frame has no process of its own, and the connection to it ends.
          for (const host of ["127.0.0.1", "localhost"]) {
            await page.evaluate(
              (to) =>
                new Promise((loaded) => {
                  const frame = document.querySelectorAll("iframe")[1]!;
                  frame.onload = loaded;
                  frame.src = `//${to}:${location.port}/closed?again`;
                }),
              host,
            );
          }
        }
        expect(await values()).toEqual([...before, ...before, ...before]);
        await screenshotMasked(page, { type: "png" });
        expect(during).toEqual([...masked, ...masked, ...masked]);
        expect(await values()).toEqual([...before, ...before, ...before]);
      }
    } finally {
      await page.close();
    }
  }, 30_000);

  it("leaves a page that is offline offline", async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(`${base}/closed`);
      await page.evaluate(() => addEventListener("online", () => (document.title = "Back online")));
      await context.setOffline(true);
      for (let i = 0; i < 2; i++) await screenshotMasked(page, { type: "png" });
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => [navigator.onLine, document.title])).toEqual([false, "Components"]);
    } finally {
      await context.close();
    }
  }, 30_000);

  it("masks a field that was filled from the password store, whatever it is called", async () => {
    const page = await browser.newPage();
    try {
      await page.goto(`${base}/form`);
      await page.$eval("#user", (e, marker) => e.setAttribute(marker, ""), SECRET_FIELD_MARKER);
      const shot = page.screenshot.bind(page);
      let during = "";
      page.screenshot = (async (o?: Parameters<typeof shot>[0]) => {
        during = await page.inputValue("#user");
        return shot(o);
      }) as typeof page.screenshot;
      await screenshotMasked(page, { type: "png" });
      expect(during).toBe("********");
      expect(await page.inputValue("#user")).toBe("alice@example.test");
      expect((await extractDomSummary(page)).outline).not.toContain("alice@example.test");
    } finally {
      await page.close();
    }
  }, 30_000);

  it("masks card number and PIN names past a file input, and the page summary masks the same fields", async () => {
    const page = await browser.newPage();
    const upload = path.join(workspace, "scan.pdf");
    fs.writeFileSync(upload, "%PDF-1.4\n");
    const values = () =>
      page.$$eval("#cc, #pin, #city", (els) => els.map((e) => (e as HTMLInputElement).value));
    try {
      await page.goto(`${base}/names`);
      await page.setInputFiles("#file", upload);
      const shot = page.screenshot.bind(page);
      let during: string[] = [];
      page.screenshot = (async (o?: Parameters<typeof shot>[0]) => {
        during = await values();
        return shot(o);
      }) as typeof page.screenshot;
      await screenshotMasked(page, { type: "png" });
      expect(during).toEqual(["********", "********", "Springfield"]);
      expect(await values()).toEqual(["4111111111111111", "2468", "Springfield"]);
      expect(await page.$eval("#file", (e) => (e as HTMLInputElement).files?.length)).toBe(1);

      const summary = await extractDomSummary(page);
      expect(summary.outline).not.toContain("4111111111111111");
      expect(summary.outline).not.toContain("2468");
      expect(summary.outline).toContain("Springfield");
    } finally {
      await page.close();
    }
  }, 30_000);
});
