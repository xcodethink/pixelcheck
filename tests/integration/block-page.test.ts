/**
 * Pages that stand in the way of the one asked for, ordinary pages that look
 * like them, and blank pages, in a real browser. An ordinary page must never
 * be taken for one in the way.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser } from "playwright";

import { openPageInSession } from "../../src/core/browser/open-page.js";
import { act } from "../../src/core/primitives/act.js";
import { see, type SeeOptions, type SeeResult } from "../../src/core/primitives/see.js";
import { SeeResultSchema } from "../../src/core/result-schema.js";
import { startRealServer, type RealServer } from "../helpers/real-server.js";

const BOX = "https://www.google.com/recaptcha/api2/anchor?ar=1&k=x&size=normal";
const BADGE = "https://www.google.com/recaptcha/api2/anchor?ar=1&k=x&size=invisible";
const TURNSTILE = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/x/";
const frame = (src: string, w = 304, h = 78): string => `<iframe src="${src}" width="${w}" height="${h}"></iframe>`;
const long = "A CAPTCHA asks you to verify you are human, or to confirm that you are not a robot, before a site lets you in. ".repeat(12);

interface Sample {
  status?: number;
  title?: string;
  body: string;
}

const IN_THE_WAY: Record<string, Sample & { kind: string }> = {
  "a check of the browser with its script": {
    kind: "bot_check",
    status: 403,
    title: "Just a moment...",
    body: `<h1>shop.example</h1><p>Verifying you are human. This may take a few seconds.</p><p>shop.example needs to review the security of your connection before proceeding.</p><script src="/cdn-cgi/challenge-platform/h/g/orchestrate/x"></script>`,
  },
  "a check of the browser told by its status": {
    kind: "bot_check",
    status: 503,
    body: "<h1>Checking your browser before accessing shop.example</h1><p>This process is automatic. Your browser will redirect shortly.</p>",
  },
  "a CAPTCHA after unusual traffic": {
    kind: "captcha",
    status: 429,
    body: `<p>Our systems have detected unusual traffic from your computer network.</p>${frame(BOX)}`,
  },
  "a CAPTCHA in a closed shadow root": {
    kind: "captcha",
    status: 403,
    body: `<h1>shop.example</h1><p>Verify you are human by completing the action below.</p><div id="host"></div>
      <script>document.getElementById("host").attachShadow({ mode: "closed" }).innerHTML = '${frame(TURNSTILE, 300, 65)}'</script>`,
  },
  "a picture to type off": {
    kind: "captcha",
    body: `<h4>Enter the characters you see below</h4><p>Sorry, we just need to make sure you're not a robot.</p><form><input type="search" name="q"><input id="captchacharacters" name="field-keywords"><button>Continue</button></form>`,
  },
  "a button to hold": {
    kind: "captcha",
    status: 403,
    body: `<h1>Before we continue...</h1><p>Press &amp; Hold to confirm you are a human (and not a bot).</p><div id="px-captcha" style="width: 310px; height: 100px"></div>`,
  },
  "a refusal by a firewall": {
    kind: "blocked",
    status: 403,
    body: "<h1>Sorry, you have been blocked</h1><h2>You are unable to access shop.example</h2>",
  },
  "a refusal with a reference": {
    kind: "blocked",
    status: 403,
    title: "Access Denied",
    body: `<h1>Access Denied</h1>You don't have permission to access "http://shop.example/" on this server.<p>Reference #18.2c5f1ab8.1766.3f2a</p>`,
  },
  "a refusal for asking too often": { kind: "blocked", status: 429, body: "<h1>429 Too Many Requests</h1>" },
};

const ORDINARY: Record<string, Sample & { kind?: string }> = {
  "an article about CAPTCHAs with one to try": { status: 200, body: `<h1>Are you a robot?</h1><p>${long}</p>${frame(BOX)}` },
  "the same article behind a 403": { status: 403, body: `<h1>Access denied: you have been blocked</h1><p>${long}</p>` },
  "a sign-in page with a CAPTCHA": {
    kind: "captcha_in_form",
    body: `<h1>Sign in</h1><form><input type="email" name="email"><input type="password" name="password">${frame(BOX)}<button>Sign in</button></form>`,
  },
  "a contact form with an invisible CAPTCHA": {
    body: `<h1>Contact</h1><form><input name="name"><textarea name="message"></textarea><button>Send</button></form>${frame(BADGE, 256, 60)}`,
  },
  "a page that belongs to someone else": { status: 403, body: "<h1>403</h1><p>You do not have permission to view this project. Ask its owner for access.</p>" },
  "a page that looks at the browser's version": { body: "<h1>Checking your browser</h1><p>Your browser is supported.</p>" },
  "a service that is down for maintenance": { status: 503, body: "<h1>We'll be right back</h1><p>The shop is closed for maintenance.</p>" },
  "a report of an incident": { body: "<h1>Status</h1><p>Incident ID 4411: elevated error rates. Resolved.</p>" },
};

const BLANK: Record<string, Sample & { why: string }> = {
  "a page without content": { why: "the site sent a page without content", body: "" },
  "a page whose script is missing": { why: "a script of the page failed to load", body: `<div id="app"></div><script src="/missing.js"></script>` },
  "a page whose script fails": { why: "a script of the page ended with an error", body: `<div id="app"></div><script>nothing.here()</script>` },
  "a page whose script does nothing": { why: "its scripts ran without an error and put nothing on it", body: `<div id="app"></div><script>void 0</script>` },
  "a page that is still loading": {
    why: "it was still loading",
    body: `<div id="app"></div><script>fetch("/slow").then(() => { document.getElementById("app").textContent = "Here" })</script>`,
  },
};

const NOT_BLANK: Record<string, Sample> = {
  "a drawing": { body: `<canvas width="300" height="200"></canvas>` },
  "a background picture": { body: `<div style="height: 300px; background-image: linear-gradient(red, blue)"></div>` },
  "a component of its own": {
    body: `<x-app></x-app><script>customElements.define("x-app", class extends HTMLElement { connectedCallback() { this.style.display = "block"; this.attachShadow({ mode: "open" }).innerHTML = "<p>Hello</p>" } })</script>`,
  },
};

const samples: Record<string, Sample> = { ...IN_THE_WAY, ...ORDINARY, ...BLANK, ...NOT_BLANK };
const names = Object.keys(samples);

let server: http.Server;
let base: string;
let workspace: string;
let browser: Browser;
let mcp: RealServer;

beforeAll(async () => {
  let checked = false;
  server = http.createServer((req, res) => {
    const send = ({ status = 200, title = "Shop", body }: Sample): void => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>${title}</title>${body}`);
    };
    if (req.url === "/missing.js") return void res.writeHead(404).end();
    if (req.url === "/slow") return void setTimeout(() => res.end("{}"), 12_000);
    if (req.url?.startsWith("/cdn-cgi/")) return void res.writeHead(200, { "content-type": "text/javascript" }).end("");
    if (req.url === "/checked-once") {
      if (checked) return send({ body: "<h1>Welcome to the shop</h1>" });
      checked = true;
      const { title, body } = IN_THE_WAY["a check of the browser with its script"]!;
      return send({ status: 403, title, body: `${body}<script>setTimeout(() => location.reload(), 4000)</script>` });
    }
    if (req.url === "/leads-to-captcha") return send({ body: `<h1>Shop</h1><a id="go" href="/${names.indexOf("a button to hold")}">Go</a>` });
    send(samples[names[Number(req.url?.slice(1))] ?? ""] ?? { status: 404, body: "" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "block-page-"));
  browser = await chromium.launch({ headless: true });
  mcp = await startRealServer(path.join(workspace, "home"), {});
}, 60_000);

afterAll(async () => {
  await mcp?.close();
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** Open pages as `see` does, with the CAPTCHA services answered here instead of over the network. */
const open: NonNullable<SeeOptions["_open"]> = async (cfg) => {
  const context = await browser.newContext({ viewport: cfg.viewport });
  await context.route(/google\.com|cloudflare\.com/, (route) => route.fulfill({ contentType: "text/html", body: "<p>I'm not a robot</p>" }));
  const opened = await openPageInSession({ context, page: await context.newPage() }, cfg, false);
  return { ...opened, close: () => context.close() };
};

const look = (at: string): Promise<SeeResult> => see({ url: `${base}${at}`, artifactsRoot: workspace, _open: open });
const sample = (name: string): Promise<SeeResult> => look(`/${names.indexOf(name)}`);

describe("a page in the way of the one asked for", () => {
  it.concurrent.each(Object.entries(IN_THE_WAY))("is told: %s", async (name, { kind }) => {
    const r = await sample(name);
    expect(r.status).toBe("ok");
    expect(r.page_problem?.kind).toBe(kind);
    expect(r.page_problem!.evidence.length).toBeGreaterThan(1);
    expect(SeeResultSchema.parse(r).page_problem).toEqual(r.page_problem);
  }, 90_000);

  it("is waited for while the site checks the browser, and is no problem once it opens", async () => {
    const r = await look("/checked-once");
    expect(r.title).toBe("Shop");
    expect(r.dom?.headings).toEqual(["h1: Welcome to the shop"]);
    expect(r.page_problem).toBeUndefined();
    expect(r.may_still_be_loading).toBeUndefined();
  }, 60_000);

  it("is told by act when a step leads there", async () => {
    const r = await act({ url: `${base}/leads-to-captcha`, steps: [{ type: "click", selector: "#go" }], artifactsRoot: workspace });
    expect(r.page_problem).toMatchObject({ kind: "captcha" });
  }, 60_000);
});

describe("an ordinary page", () => {
  it.concurrent.each(Object.entries(ORDINARY))("is not taken for one: %s", async (name, { kind }) => {
    expect((await sample(name)).page_problem?.kind).toBe(kind);
  }, 90_000);
});

describe("a blank page", () => {
  it.concurrent.each(Object.entries(BLANK))("says why: %s", async (name, { why }) => {
    expect((await sample(name)).page_problem).toEqual({ kind: "blank", evidence: [why] });
  }, 90_000);

  it.concurrent.each(Object.entries(NOT_BLANK))("is not one with %s on it", async (name) => {
    expect((await sample(name)).page_problem).toBeUndefined();
  }, 90_000);
});

describe("the reply to an AI", () => {
  const last = async (name: string): Promise<string> => (await mcp.call("see", { url: `${base}/${names.indexOf(name)}` })).texts.at(-1)!;

  it("ends with what the page is and what to do", async () => {
    expect(await last("a button to hold")).toMatch(
      /^This is a CAPTCHA, not the page that was asked for \(.*HTTP status 403.*\)\. PixelCheck does not solve one, and a retry shows it again\. Tell your user/,
    );
    expect(await last("a refusal by a firewall")).toMatch(/^The site refused this browser, .*Do not retry/);
    expect(await last("a page whose script is missing")).toBe("The page is blank: no text, picture or control on it. Why: a script of the page failed to load.");
    expect(await last("a page that belongs to someone else")).toMatch(/^The page answered HTTP 403/);
  }, 90_000);

  it("says which page it is when two are compared, without saying which side", async () => {
    const [blocked, shop] = ["a refusal by a firewall", "a page that looks at the browser's version"].map((n) => ({ url: `${base}/${names.indexOf(n)}` }));
    const asked = await mcp.call("compare", { a: blocked, b: shop });
    const request = JSON.parse(asked.texts[0]!) as { judgement_id: string; how_to_answer: string; criteria: Array<{ id: string }> };
    expect(request.how_to_answer.match(/(?:First|Second) page: The site refused this browser/g)).toHaveLength(1);
    const answer = {
      per_criterion: request.criteria.map(({ id }) => ({ criterion_id: id, score_first: 5, score_second: 5, rationale: "Alike." })),
      overall_winner: "tie",
      summary: "Alike.",
    };
    const judged = await mcp.call("compare", { judgement_id: request.judgement_id, answer });
    const result = JSON.parse(judged.texts[0]!) as Record<"side_a" | "side_b", { page_problem?: { kind: string } }>;
    expect(result.side_a.page_problem?.kind).toBe("blocked");
    expect(result.side_b.page_problem).toBeUndefined();
  }, 90_000);
});
