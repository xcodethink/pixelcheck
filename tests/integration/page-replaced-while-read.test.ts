/**
 * A reply is about one page, with real Chromium.
 *
 * A sign-in form often goes on to the account a moment after the click. The
 * page is quiet until then, so it counts as settled, and is replaced while
 * its address, title, screenshot and text are read one after the other. The
 * reply then had the address of the form and the text of the account, and
 * for a title what Playwright says of a page on its way: "Loading " and the
 * address, with the token in it. A page that is replaced is now read again,
 * whole.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";

import { act, type ActOptions, type ActResult, type ActStep } from "../../src/core/primitives/act.js";
import { see } from "../../src/core/primitives/see.js";
import { redactUrl } from "../../src/core/url-redaction.js";

const TOKEN = "hunter2-secret";

let server: http.Server;
let origin: string;
let workspace: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const after = url.searchParams.get("after") ?? "0";
    // The page after the sign-in can be slow to answer.
    const answer = url.searchParams.get("answer") === "1000" ? 1_000 : 0;
    const send = (title: string, body: string, wait = 0): void => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><title>${title}</title><h1>${title} page</h1>${body}`);
      }, wait);
    };
    const goOn = `setTimeout(() => { location.href = "/account?access_token=${TOKEN}&answer=${answer}"; }, ${Number(after)})`;
    if (url.pathname === "/login") send("Login", `<button onclick='${goOn}'>Sign in</button>`);
    // Goes on by itself, as a page that says "signing you in" does.
    else if (url.pathname === "/interstitial") send("Interstitial", `<script>${goOn}</script>`);
    // Two pages in a row, the second one a moment after the first.
    else if (url.pathname === "/hop") send("Hop", `<script>setTimeout(() => { location.href = "/account"; }, ${Number(after)})</script>`);
    else if (url.pathname === "/to-hop") send("To hop", `<button onclick="setTimeout(() => { location.href = '/hop?after=${Number(after)}'; }, 400)">Go</button>`);
    // Never stays: a new document at the same address every `after` ms.
    else if (url.pathname === "/restless") send("Restless", `<script>setTimeout(() => location.reload(), ${Number(after)})</script>`);
    // The answer to its form is at the address of the form.
    else if (url.pathname === "/form" && req.method === "POST") send("Sent", "<p>Thank you</p>");
    else if (url.pathname === "/form") send("Form", `<form method="post"><button type="button" onclick="setTimeout(() => this.form.submit(), 400)">Send</button></form>`);
    // Another view of the same document.
    else if (url.pathname === "/app") {
      send("App", `<button onclick="setTimeout(() => { history.pushState({}, '', '/app/inbox'); document.title = 'Inbox'; document.querySelector('h1').textContent = 'Inbox page'; }, 400)">Open</button>`);
    } else send("Account", "<p>Welcome back</p>", answer);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "page-replaced-"));
}, 60_000);

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const CLICK: ActStep[] = [{ type: "click", selector: "button" }];
const run = (page: string, opts: Partial<ActOptions> = {}): Promise<ActResult> =>
  act({ url: origin + page, steps: CLICK, artifactsRoot: workspace, timeoutMs: 10_000, ...opts });

/** Which page each part of a result is about. */
const partsOf = (r: Pick<ActResult, "url_final" | "title" | "dom">): string[] => [
  new URL(r.url_final).pathname.split("/").at(-1)!,
  r.title.toLowerCase(),
  /h1: (\S+(?: \S+)?) page/.exec(r.dom?.summary ?? "")?.[1]?.toLowerCase() ?? "",
];

describe("a page that is replaced a moment after the click", () => {
  // From well before the page counts as settled to well after its capture.
  it.each([100, 250, 300, 350, 400, 450, 500, 600, 800, 1200])("after %i ms: every part of the reply is about the same page", async (after) => {
    const r = await run(`/login?after=${after}`);
    expect(r.status).toBe("ok");
    const [address, title, text] = partsOf(r);
    expect([title, text]).toEqual([address, address]);
    expect(r.title).not.toContain(TOKEN);
    if (after <= 450) expect(address).toBe("account");
  }, 30_000);

  it("is waited for when the server takes a second to answer", async () => {
    const r = await run("/login?after=350&answer=1000");
    expect(partsOf(r)).toEqual(["account", "account", "account"]);
    expect(r).not.toHaveProperty("may_still_be_loading");
  }, 30_000);

  it("has one screenshot, of the page the reply is about", async () => {
    const r = await run("/login?after=400");
    const dir = path.dirname(r.screenshot!.path);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".png"))).toEqual([path.basename(r.screenshot!.path)]);
  }, 30_000);

  it("is read where a second redirect leads", async () => {
    const r = await run("/to-hop?after=350");
    expect(partsOf(r)).toEqual(["account", "account", "account"]);
  }, 30_000);

  // While the page is read for the second time, at one moment or another.
  it.each([450, 550, 650, 750, 850, 1000])("and a second redirect after %i ms does not mix two pages either", async (after) => {
    const [address, title, text] = partsOf(await run(`/to-hop?after=${after}`));
    expect([title, text]).toEqual([address, address]);
  }, 30_000);

  it("is told apart at the same address: the answer to a form", async () => {
    const r = await run("/form");
    expect(partsOf(r)).toEqual(["form", "sent", "sent"]);
  }, 30_000);

  it("another view of an app counts as another page", async () => {
    const r = await run("/app");
    expect(partsOf(r)).toEqual(["inbox", "inbox", "inbox"]);
  }, 30_000);

  it("with a wait_for of the call's own too, and without a word on loading, which such a call never gets", async () => {
    for (const after of [0, 50, 100, 200]) {
      const r = await run(`/login?after=${after}`, { waitFor: "load" });
      const [address, title, text] = partsOf(r);
      expect([title, text]).toEqual([address, address]);
      expect(r).not.toHaveProperty("may_still_be_loading");
    }
  }, 60_000);
});

describe("see", () => {
  it.each([250, 350, 450, 600, 800, 1000, 1500])("a page that goes on by itself after %i ms: one page in the reply", async (after) => {
    const r = await see({ url: `${origin}/interstitial?after=${after}`, artifactsRoot: workspace, timeoutMs: 10_000 });
    expect(r.status).toBe("ok");
    const [address, title, text] = partsOf(r);
    expect([title, text]).toEqual([address, address]);
    expect(r.title).not.toContain(TOKEN);
  }, 30_000);

  it("a page that never stays is given back in good time, and flagged when it was never quiet", async () => {
    for (const after of [200, 400]) {
      const r = await see({ url: `${origin}/restless?after=${after}`, artifactsRoot: workspace, timeoutMs: 10_000 });
      expect(r.status).toBe("ok");
      if (after === 200) expect(r.may_still_be_loading).toBe(true);
      expect(r.duration_ms).toBeLessThan(15_000);
    }
  }, 60_000);
});

it("the address of a reply is masked like any other address the page chose", async () => {
  const r = await run("/login?after=400");
  expect(r.url_final).toContain(TOKEN);
  expect(redactUrl(r.url_final, r.url_input)).not.toContain(TOKEN);
}, 30_000);
