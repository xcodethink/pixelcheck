/**
 * `act` waits for what its last step started, with real Chromium.
 *
 * A click that sends a request shows "Processing" first and the result when
 * the answer comes. The page used to be captured right after the last step,
 * so the reply showed "Processing" with `status: "ok"` and nothing to say
 * the page was still working. After a step that can change the page, `act`
 * now waits up to 3 s for it to settle, the way it does after opening one,
 * and says `may_still_be_loading` when it had not.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { chromium } from "playwright";

import { settleAfterStep, trackRequests } from "../../src/core/page-settle.js";
import { act, type ActOptions, type ActResult, type ActStep } from "../../src/core/primitives/act.js";

const PAGES: Record<string, (d: string) => string> = {
  // A click sends a request that is answered after `d` ms.
  "/pay": (d) => `<title>Pay</title><h1 id="h">Cart</h1><button id="pay">Pay</button><button id="other">Other</button><p id="saw"></p>
<script>
  pay.onclick = async () => { h.textContent = "Processing"; h.textContent = await (await fetch("/api?d=${d}")).text(); };
  other.onclick = () => { saw.textContent = "The second click saw: " + h.textContent; };
</script>`,
  // Asks for news every second, whatever else happens.
  "/poll": () => `<title>Poll</title><h1 id="h">Off</h1><button id="b">Turn on</button><p id="n">0</p>
<script>
  let n = 0;
  setInterval(async () => { await (await fetch("/api?d=50")).text(); document.title = "Poll " + ++n; }, 1000);
  b.onclick = () => { h.textContent = "On"; };
</script>`,
  // A link to a page the server takes `d` ms to answer with, and an in-page address change.
  "/links": (d) => `<title>Links</title><h1>Links</h1><a id="slow" href="/done?d=${d}&token=tok-4f1c9a77e2">Go</a>
<button id="push">Tab</button><button id="stay">Stay</button>
<script>
  push.onclick = () => history.pushState({}, "", "/links/tab-2");
  stay.onclick = () => { document.title = "Stayed"; };
</script>`,
  "/done": () => `<title>Done</title><h1>Done</h1>`,
};

let server: http.Server;
let origin: string;
let workspace: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const d = url.searchParams.get("d") ?? "0";
    const asked = Number(d);
    const wait = asked < 10_000 ? asked : 0;
    const send = (type: string, body: string) => {
      res.writeHead(200, { "content-type": `${type}; charset=utf-8` });
      res.end(body);
    };
    if (url.pathname === "/api") setTimeout(() => send("text/plain", "Paid"), wait);
    else if (url.pathname === "/done") setTimeout(() => send("text/html", `<!doctype html>${PAGES["/done"]!(d)}`), wait);
    else send("text/html", `<!doctype html>${(PAGES[url.pathname] ?? PAGES["/done"]!)(d)}`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "act-waits-"));
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(workspace, { recursive: true, force: true });
});

const run = (page: string, steps: ActStep[], opts: Partial<ActOptions> = {}): Promise<ActResult> =>
  act({ url: origin + page, steps, artifactsRoot: workspace, timeoutMs: 10_000, ...opts });
const click = (selector: string): ActStep => ({ type: "click", selector });

describe("the page a click leaves behind", () => {
  for (const fullPage of [true, false]) {
    for (const d of [100, 300, 800, 1500]) {
      it(`is captured with the result that came after ${d} ms (full_page: ${fullPage})`, async () => {
        const r = await run(`/pay?d=${d}`, [click("#pay")], { fullPage });
        expect(r.error).toBeUndefined();
        expect(r.dom?.headings).toEqual(["h1: Paid"]);
        expect(r).not.toHaveProperty("may_still_be_loading");
      }, 30_000);
    }

    it(`shows the result that came after 2500 ms, or says it may still be loading (full_page: ${fullPage})`, async () => {
      const r = await run("/pay?d=2500", [click("#pay")], { fullPage });
      expect(r.status).toBe("ok");
      if (r.dom?.headings[0] !== "h1: Paid") expect(r.may_still_be_loading).toBe(true);
    }, 30_000);
  }

  it("is flagged when it is still working after 3 s, and the call does not fail", async () => {
    const r = await run("/pay?d=9000", [click("#pay")], { fullPage: false });
    expect(r.status).toBe("ok");
    expect(r.dom?.headings).toEqual(["h1: Processing"]);
    expect(r.may_still_be_loading).toBe(true);
    expect(r.duration_ms).toBeLessThan(9_000);
  }, 30_000);
});

describe("which steps are waited for", () => {
  it("a click before a screenshot, so the screenshot shows the result", async () => {
    const r = await run("/pay?d=800", [click("#pay"), { type: "screenshot", label: "after" }]);
    // The page shows the same thing at the end, so the captures are the same.
    expect(r.dom?.headings).toEqual(["h1: Paid"]);
    expect(r.steps[1]!.screenshot!.sha256).toBe(r.screenshot!.sha256);
  }, 30_000);

  it("a scroll between them changes nothing", async () => {
    const r = await run("/pay?d=800", [click("#pay"), { type: "scroll", delta_y: 0 }, { type: "screenshot", full_page: false }], { fullPage: false });
    expect(r.steps[2]!.screenshot!.sha256).toBe(r.screenshot!.sha256);
    expect(r.dom?.headings).toEqual(["h1: Paid"]);
  }, 30_000);

  it("not a click before another click, which waits for its own element", async () => {
    const r = await run("/pay?d=1500", [click("#pay"), click("#other")]);
    expect(r.dom?.text_excerpt).toContain("The second click saw: Processing");
    expect(r.dom?.headings).toEqual(["h1: Paid"]);
  }, 30_000);

  it("none when the call has its own wait_for", async () => {
    const r = await run("/pay?d=2500", [click("#pay")], { fullPage: false, waitFor: "load" });
    expect(r.dom?.headings).toEqual(["h1: Processing"]);
    expect(r).not.toHaveProperty("may_still_be_loading");
  }, 30_000);
});

it("a page that polls every second does not take the full 3 s each time", async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${origin}/poll`);
    const requests = trackRequests(page, { navigations: true });
    const took: number[] = [];
    for (let i = 0; i < 4; i++) {
      await page.click("#b");
      const t0 = Date.now();
      expect(await settleAfterStep(page, requests)).toBe(true);
      took.push(Date.now() - t0);
    }
    requests.stop();
    expect(Math.max(...took), took.join(" ")).toBeLessThan(1_500);
  } finally {
    await browser.close();
  }
}, 30_000);

describe("navigated_to", () => {
  it("names the page a click led to, without its credentials, once it has opened", async () => {
    const r = await run("/links?d=1200", [click("#stay"), click("#slow")]);
    expect(r.dom?.headings).toEqual(["h1: Done"]);
    expect(r.steps[0]).not.toHaveProperty("navigated_to");
    expect(r.steps[1]!.navigated_to).toBe(`${origin}/done?d=1200&token=[redacted]`);
    expect(r).not.toHaveProperty("may_still_be_loading");
  }, 30_000);

  it("is given for an address the page changed itself, and for a goto step", async () => {
    const r = await run("/links", [click("#push"), { type: "goto", url: `${origin}/done` }]);
    expect(r.steps.map((s) => s.navigated_to)).toEqual([`${origin}/links/tab-2`, `${origin}/done`]);
  }, 30_000);

  it("is absent when a goto step fails, though the browser then shows an error page of its own", async () => {
    const r = await run("/links", [{ type: "goto", url: "http://127.0.0.1:1/" }]);
    expect(r.steps[0]!.status).toBe("error");
    expect(r.steps[0]).not.toHaveProperty("navigated_to");
  }, 30_000);
});
