/**
 * `see` and `act` in the browsers other than Chromium, for real: what they
 * report of a page is what Chromium reports, the network guard holds in
 * them, and nothing of them is left when their owner ends.
 *
 * Needs `npm run build` and the browsers themselves:
 * `node dist/cli.js install firefox`.
 */
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { OTHER_BROWSERS, type BrowserName } from "../../src/core/browser/browser-name.js";
import { _setResolverForTests } from "../../src/core/net-guard/judge.js";
import { _setDialForTests } from "../../src/core/net-guard/proxy.js";
import { act, type ActStep } from "../../src/core/primitives/act.js";
import { see, type SeeResult } from "../../src/core/primitives/see.js";
import { buildDefaultRegistry, makeCallToolHandler } from "../../src/mcp/server.js";
import { processesUnder, running } from "../helpers/processes.js";
import { startRealServer, waitUntil, type RealServer } from "../helpers/real-server.js";

const POSIX = process.platform !== "win32";
/** CI machines are several times slower than a developer's. */
const SLOW = process.env.CI ? 5 : 1;
const KILLS = 10;

let workspace: string;

beforeAll(() => {
  workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "other-browsers-")));
});
afterAll(() => {
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const listen = (server: http.Server): Promise<number> =>
  new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
const close = (server: http.Server): Promise<void> => {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
};
const html = (res: http.ServerResponse, body: string): void => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><html lang="en">${body}</html>`);
};

describe.each(OTHER_BROWSERS)("what is reported of a page in %s", (browser) => {
  const FIXTURES = path.resolve("tests/fixtures");
  /** Pages with something on them for each part of a result. */
  const PAGES = [
    "form-page.html",
    "a11y-broken-page.html",
    "lazy-load-page.html",
    "dense-scroll-page.html",
    "prompt-injection-page.html",
    "test-site/index.html",
    "test-site/sign-in.html",
    "test-site/overlay.html",
    "test-site/slow.html",
    "test-site/success.html",
  ];
  const OWN: Record<string, string> = {
    "/problems":
      `<title>Problems</title><h1>Problems</h1><img src="/missing.png" alt="a chart" width="80" height="40"><p>Shown</p>` +
      `<script>fetch("/data.json"); console.assert(1 === 2, "one is not two"); setTimeout(() => { throw new Error("nobody caught it"); }, 5);</script>`,
    "/report": `<title>Report</title><p id="total">Total 42</p><button id="close" onclick="window.close()">Close</button>`,
    "/steps":
      `<title>Steps</title><h1>Steps</h1><style>#menu { display: none } #open:hover + #menu { display: block } #from, #to { width: 60px; height: 40px }</style>` +
      `<button id="open">Menu</button><div id="menu">Settings</div><select id="size"><option value="s">Small</option><option value="m">Medium</option></select>` +
      `<input id="file" type="file" onchange="say('got ' + this.files[0].name)"><input id="name" onkeydown="if (event.key === 'Enter') say('hello ' + this.value)">` +
      `<div id="from" draggable="true">Card</div><div id="to">Done</div><button id="ask" onclick="say(confirm('Delete it?') ? 'deleted' : 'kept')">Delete</button>` +
      `<a id="tab" href="/report" target="_blank">Report</a><button id="window" onclick="window.open('/report')">Window</button><a id="save" href="/export.csv" download>Export</a><a id="next" href="/report">Next</a><p id="out"></p>` +
      `<script>const say = (t) => { document.getElementById("out").textContent = t; }; const to = document.getElementById("to"); to.ondragover = (e) => e.preventDefault(); to.ondrop = (e) => { e.preventDefault(); say("dropped"); };</script>`,
    // Goes, once it is there, to an address that never answers.
    "/moves-on": `<title>Moving on</title><h1>Moving on</h1><script>addEventListener("load", () => setTimeout(() => { location.href = "/never"; }, 650))</script>`,
    "/logs": `<title>Logs</title><script>const e = new TypeError("not saved"); console.error("saving failed:", e.message); console.error(e); console.error("state", { step: 2 });</script>`,
  };
  let site: http.Server;
  let origin: string;

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      const { pathname } = new URL(req.url ?? "/", "http://x");
      if (OWN[pathname]) return html(res, OWN[pathname]);
      if (pathname === "/never") return;
      if (pathname === "/export.csv") return void res.writeHead(200, { "content-type": "text/csv" }).end("a,b");
      const file = path.join(FIXTURES, pathname);
      if (PAGES.includes(pathname.slice(1))) return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fs.readFileSync(file));
      res.writeHead(404).end();
    });
    origin = `http://127.0.0.1:${await listen(site)}`;
  });
  afterAll(() => close(site));

  const look = (page: string, name: BrowserName): Promise<SeeResult> => see({ url: `${origin}${page}`, browser: name, artifactsRoot: workspace });

  /** What does not depend on the fonts and the speed of a browser. */
  const facts = (r: SeeResult): object => ({
    status: r.status,
    error: r.error,
    title: r.title,
    url: r.url_final,
    dom: r.dom,
    width: r.screenshot?.width,
    overflow: r.layout?.horizontal_overflow,
    problem: r.page_problem,
    failed: r.diagnostics?.network?.requests.filter((q) => (q.status ?? 0) >= 400).map((q) => [q.url, q.status]),
    requests: r.diagnostics?.network?.request_count,
    loading: r.may_still_be_loading,
  });

  it.each([...PAGES.map((p) => `/${p}`), "/problems"])("is what Chromium shows: %s", async (page) => {
    const [ours, chromium] = [await look(page, browser), await look(page, "chromium")];
    expect(facts(ours)).toEqual(facts(chromium));
    expect(ours.status).toBe("ok");
    expect(ours.browser).toBe(browser);
    expect(ours.screenshot!.height).toBeGreaterThan(0);
  }, 120_000);

  // Chromium does not answer about such a page at all; the others still do.
  it("is still loading while it is on its way to another address", async () => {
    const r = await look("/moves-on", browser);
    expect(r.error).toBeUndefined();
    expect(r.may_still_be_loading).toBe(true);
  }, 120_000);

  it("has each of its problems once, in the words Chromium has for them", async () => {
    const told = (r: SeeResult): string[] => r.console!.errors.map((e) => `${e.type}: ${e.text}`).sort();
    const [ours, chromium] = [await look("/problems", browser), await look("/problems", "chromium")];
    expect(told(ours)).toEqual(told(chromium));
    expect(ours.console!.errors_count).toBe(4);
  }, 120_000);

  it("has what the page logged, with what is in its objects", async () => {
    const { console: seen } = await look("/logs", browser);
    const texts = seen!.errors.map((e) => e.text);
    expect(texts[0]).toBe("saving failed: not saved");
    expect(texts[1]).toMatch(/^TypeError: not saved/);
    expect(texts[2]).toMatch(/^state .*step.*2/);
    expect(texts).toHaveLength(3);
  }, 60_000);

  it("says nothing of how much moved on it, which this browser does not measure", async () => {
    const { diagnostics } = await look("/problems", browser);
    expect(diagnostics!.performance!.cls).toBeNull();
    expect(diagnostics!.performance!.load_ms).toBeGreaterThan(0);
  }, 60_000);

  it("comes from steps that do what they do in Chromium, new tabs, dialogs and downloads included", async () => {
    const file = path.join(workspace, "order.txt");
    fs.writeFileSync(file, "one box");
    vi.stubEnv("PIXELCHECK_UPLOAD_DIR", workspace);
    /** Run them on a new page, and show what is on it after each. */
    const run = async (name: BrowserName, steps: ActStep[]) => {
      const r = await act({ url: `${origin}/steps`, browser: name, steps, artifactsRoot: workspace });
      return { steps: r.steps.map(({ status, output, error, navigated_to }) => ({ status, output, error, navigated_to })), title: r.title, url: r.url_final, text: r.dom?.text_excerpt };
    };
    for (const steps of [
      [{ type: "hover", selector: "#open" }, { type: "wait_for", selector: "#menu", state: "visible" }, { type: "select", selector: "#size", label: "Medium" }],
      [{ type: "upload", selector: "#file", files: ["order.txt"] }],
      [{ type: "fill", selector: "#name", value: "Ana" }, { type: "press", selector: "#name", key: "Enter" }],
      [{ type: "drag", from: "#from", to: "#to" }],
      [{ type: "click", selector: "#ask", on_dialog: "accept" }],
      [{ type: "click", selector: "#ask" }],
      // Straight on to the new tab, which these browsers tell of a moment later.
      [{ type: "click", selector: "#tab" }, { type: "tab", do: "switch", index: 1 }, { type: "wait_for", selector: "#total" }],
      [{ type: "click", selector: "#window" }, { type: "tab", do: "switch", index: 1 }, { type: "click", selector: "#close" }],
      [{ type: "click", selector: "#save" }],
      [{ type: "click", selector: "#next" }, { type: "back" }, { type: "back" }],
    ] as ActStep[][]) {
      const [ours, chromium] = [await run(browser, steps), await run("chromium", steps)];
      expect(ours, JSON.stringify(steps)).toEqual(chromium);
    }
    vi.unstubAllEnvs();
  }, 300_000);

  it("is the reason in plain words when the page does not open", async () => {
    const free = http.createServer();
    const port = await listen(free);
    await close(free);
    const refused = await see({ url: `http://127.0.0.1:${port}/`, browser, artifactsRoot: workspace });
    expect(refused.status).toBe("error");
    expect(refused.error).toMatch(/refused/i);
    expect(refused.error).toContain(`127.0.0.1:${port}`);
  }, 60_000);
});

describe.each(OTHER_BROWSERS)("the network guard in %s", (browser) => {
  /** site.test's address: public as the guard judges it, served from 127.0.0.1. */
  const SITE_ADDRESS = "203.0.113.10";
  const secretHits: string[] = [];
  const udpHits: string[] = [];
  let site: http.Server;
  let secret: http.Server;
  let udp: dgram.Socket;
  let SITE = 0;
  let SECRET = 0;

  beforeAll(async () => {
    secret = http.createServer((req, res) => {
      secretHits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { "content-type": "text/plain" }).end("secret");
    });
    secret.on("upgrade", (req, socket) => {
      secretHits.push(`UPGRADE ${req.url}`);
      socket.destroy();
    });
    SECRET = await listen(secret);
    udp = dgram.createSocket("udp4");
    udp.on("message", (msg, from) => udpHits.push(`${from.port}: ${msg.length} bytes`));
    await new Promise<void>((resolve) => udp.bind(0, "127.0.0.1", () => resolve()));
    const s = `127.0.0.1:${SECRET}`;
    site = http.createServer((req, res) => {
      switch (req.url) {
        case "/go":
          return void res.writeHead(302, { location: `http://${s}/top` }).end();
        case "/hop.png":
          return void res.writeHead(302, { location: `http://${s}/hopped` }).end();
        case "/sw.js":
          return void res
            .writeHead(200, { "content-type": "text/javascript" })
            .end(`fetch("http://${s}/service-worker", { mode: "no-cors" }).catch(() => {});`);
        case "/worker.js":
          return void res
            .writeHead(200, { "content-type": "text/javascript" })
            .end(`fetch("http://${s}/worker", { mode: "no-cors" }).catch(() => {}); try { new WebSocket("ws://${s}/wsw"); } catch {}`);
        case "/slow.png":
          // Keeps the page loading while its scripts reach out.
          return void setTimeout(() => res.writeHead(200, { "content-type": "image/svg+xml" }).end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'), 2_500);
        case "/rtc":
          return html(
            res,
            `<title>RTC</title><h1>RTC</h1><img src="/slow.png"><iframe srcdoc="<p>in a frame</p>"></iframe><script>
              const frame = document.querySelector("iframe");
              const dial = (w) => {
                const Peer = w.RTCPeerConnection || w.webkitRTCPeerConnection;
                if (!Peer) return document.title += " none";
                const pc = new Peer({ iceServers: [{ urls: "stun:127.0.0.1:${udp.address().port}" }] });
                pc.createDataChannel("x"); pc.createOffer().then((offer) => pc.setLocalDescription(offer));
                document.title += " some";
              };
              dial(window); frame.onload = () => dial(frame.contentWindow);
            </script>`,
          );
        case "/":
          return html(
            res,
            `<title>Reaches out</title><h1>Reaches out</h1><link rel="icon" href="http://${s}/icon.png"><link rel="stylesheet" href="http://${s}/css">
            <link rel="preload" as="image" href="http://${s}/preload"><link rel="preconnect" href="http://${s}">
            <style>@font-face { font-family: f; src: url(http://${s}/font) } p { font-family: f; background: url(http://${s}/background) }</style><p>text</p>
            <img src="http://${s}/img"><img src="/hop.png"><img src="http://evil.test:${SECRET}/named"><iframe src="http://${s}/frame"></iframe>
            <video src="http://${s}/video"></video><img src="/slow.png"><script src="http://${s}/script"></script>
            <script>
              fetch("http://${s}/fetch", { mode: "no-cors" }).catch(() => {}); navigator.sendBeacon("http://${s}/beacon", "x");
              try { new WebSocket("ws://${s}/ws"); } catch {} new EventSource("http://${s}/events");
              new Worker("/worker.js"); navigator.serviceWorker?.register("/sw.js").catch(() => {});
            </script>`,
          );
        default:
          return void res.writeHead(404).end();
      }
    });
    SITE = await listen(site);
    _setResolverForTests(async (host) => (host === "evil.test" ? ["127.0.0.1"] : host === "site.test" ? [SITE_ADDRESS] : ["93.184.216.34"]));
    _setDialForTests((address) => (address === SITE_ADDRESS ? "127.0.0.1" : address));
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "");
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
  });
  afterAll(async () => {
    _setResolverForTests(null);
    _setDialForTests(null);
    vi.unstubAllEnvs();
    await Promise.all([close(site), close(secret)]);
    await new Promise<void>((resolve) => udp.close(() => resolve()));
  });
  beforeEach(() => {
    secretHits.length = 0;
    udpHits.length = 0;
  });

  const handle = makeCallToolHandler(buildDefaultRegistry(), () => undefined, () => null, () => null);
  const call = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> => {
    const reply = (await handle({ method: "tools/call", params: { name, arguments: { browser, ...args } } }, {
      signal: new AbortController().signal,
      requestId: 1,
      sendNotification: async () => {},
      sendRequest: async () => ({}) as never,
    } as never)) as { isError?: boolean; content: Array<{ text?: string }> };
    return { isError: reply.isError === true, text: reply.content.map((c) => c.text ?? "").join("\n") };
  };

  it("lets nothing on a page reach a port of this machine", async () => {
    const r = await call("see", { url: `http://site.test:${SITE}/` });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("Reaches out");
    expect(secretHits).toEqual([]);
    expect(r.text).toContain(`- http://127.0.0.1:${SECRET} (this machine (loopback))`);
    expect(r.text).toContain(`- http://evil.test:${SECRET} (`);
  }, 90_000);

  it("stops the page itself from going there, and the browser from asking for that site's icon", async () => {
    const r = await call("see", { url: `http://site.test:${SITE}/go` });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`http://127.0.0.1:${SECRET}`);
    const act = await call("act", { url: `http://site.test:${SITE}/rtc`, steps: [{ type: "goto", url: `http://site.test:${SITE}/go` }, { type: "wait", ms: 1_000 }] });
    expect(act.isError).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(secretHits).toEqual([]);
  }, 90_000);

  it("leaves a page no WebRTC, whose UDP would go around it, in its frames neither", async () => {
    const r = await call("see", { url: `http://site.test:${SITE}/rtc` });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/RTC none none/);
    expect(udpHits).toEqual([]);
  }, 90_000);
});

describe.each(OTHER_BROWSERS)("%s through the MCP server", (browser) => {
  let site: http.Server;
  let origin: string;
  let server: RealServer | undefined;
  let home: string;
  let temp: string;
  let hanging = 0;

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      if (req.url === "/hang") return void hanging++;
      if (req.url === "/in") res.setHeader("set-cookie", "user=ana; Path=/");
      const user = /user=ana/.test(req.headers.cookie ?? "") ? "ana" : "nobody";
      html(res, `<title>Page of ${user}</title><h1>Page</h1><input id="note" oninput="document.title += ': ' + this.value">`);
    });
    origin = `http://127.0.0.1:${await listen(site)}`;
  });
  afterAll(() => close(site));
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(workspace, "home-"));
    temp = path.join(home, "tmp");
    fs.mkdirSync(temp);
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  const start = async (env: Record<string, string> = {}): Promise<RealServer> =>
    (server = await startRealServer(path.join(home, "data"), { TMPDIR: temp, TEMP: temp, TMP: temp, ...env }));
  /** What the browsers of this test's servers keep in the temp folder. */
  const leftBehind = (): string[] => fs.readdirSync(temp).filter((n) => /^(pixelcheck-|playwright_)/.test(n));

  it("is not downloaded when it is missing: the reply says how to install it, within a second", async () => {
    const empty = path.join(home, "browsers");
    fs.mkdirSync(empty);
    const s = await start({ PLAYWRIGHT_BROWSERS_PATH: empty });
    for (const [tool, args] of [["see", {}], ["act", { steps: [] }], ["see", { session: "shop" }]] as const) {
      const r = await s.call(tool, { url: `${origin}/`, browser, ...args });
      expect(r.isError).toBe(true);
      expect(r.texts[0]).toContain(`pixelcheck install ${browser}`);
      expect(r.ms).toBeLessThan(1_000 * SLOW);
    }
    expect(fs.readdirSync(empty)).toEqual([]);
    expect(leftBehind()).toEqual([]);
  }, 60_000);

  it("leaves nothing when a call has ended, whether the page opened or not", async () => {
    const s = await start();
    expect((await s.call("see", { url: `${origin}/`, browser })).json).toMatchObject({ status: "ok", browser });
    expect(leftBehind()).toEqual([]);
    expect((await s.call("see", { url: `${origin}/hang`, browser, timeout_ms: 2_000 })).isError).toBe(true);
    // Firefox still wrote its settings a moment after it said it was gone.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(leftBehind()).toEqual([]);
  }, 60_000);

  it("stays open in a session, and leaves nothing when that is closed", async () => {
    const s = await start();
    const first = await s.call("see", { session: "shop", browser, url: `${origin}/in` });
    expect(first.json).toMatchObject({ status: "ok", browser });
    const typed = await s.call("act", { session: "shop", url: `${origin}/`, steps: [{ type: "fill", selector: "#note", value: "two boxes" }] });
    expect(typed.json).toMatchObject({ status: "ok", browser });
    const look = await s.call("see", { session: "shop" });
    expect(look.json.title).toContain("Page of ana: two boxes");
    expect((await s.call("session", { action: "list" })).json.sessions).toEqual([expect.objectContaining({ name: "shop", browser })]);

    const other = await s.call("see", { session: "shop", browser: "chromium" });
    expect(other.isError).toBe(true);
    expect(other.texts[0]).toContain(`was opened with browser "${browser}", and that cannot change while it is open`);

    const record = s.records()[0]!;
    if (POSIX) expect(record.browser?.pid).toBeGreaterThan(0);
    const started = POSIX ? processesUnder(s.pid).filter((pid) => pid !== s.pid) : [];
    if (POSIX) expect(started).toContain(record.browser!.pid);
    await s.call("session", { action: "close", session: "shop" });
    if (POSIX) await waitUntil(5_000 * SLOW, () => running(started).length === 0, `${browser} to end`);
    expect(leftBehind()).toEqual([]);
  }, 120_000);

  it("goes on after an address that did not open", async () => {
    const s = await start();
    const free = http.createServer();
    const down = `http://127.0.0.1:${await listen(free)}/`;
    await close(free);
    expect((await s.call("see", { session: "shop", browser, url: down })).isError).toBe(true);
    const stay = await s.call("see", { session: "shop" });
    expect(stay.isError).toBe(true);
    expect(stay.json?.error ?? stay.texts[0]).toMatch(/no page|did not load/);
    expect((await s.call("see", { session: "shop", url: `${origin}/` })).json).toMatchObject({ status: "ok", title: expect.stringContaining("Page of nobody") });
  }, 120_000);

  it.runIf(POSIX)(`ends when the server is killed, ${KILLS} times out of ${KILLS}, and the next server deletes its files`, async () => {
    for (let i = 0; i < KILLS; i++) {
      const s = await start();
      await s.call("see", { session: "shop", browser, url: `${origin}/`, wait_for: "load" });
      // Every other time in the middle of a call as well.
      const before = hanging;
      if (i % 2 === 1) void s.call("see", { browser, url: `${origin}/hang` }).catch(() => undefined);
      if (i % 2 === 1) await waitUntil(10_000 * SLOW, () => hanging > before, "the second browser to ask for its page");
      const started = processesUnder(s.pid);
      expect(started.length).toBeGreaterThan(1);
      s.kill();
      await waitUntil(5_000 * SLOW, () => running(started).length === 0, `${browser} to end after its server was killed (${i + 1})`);
      await s.close();
    }
    const next = await start();
    await next.call("list_capabilities", {});
    await vi.waitFor(() => expect(leftBehind()).toEqual([]), { timeout: 20_000 * SLOW, interval: 100 });
  }, 300_000 * SLOW);
});
