/**
 * `see` and `act` in the browsers other than Chromium, for real: what they
 * report of a page is what Chromium reports, the network guard holds in
 * them, and nothing of them is left when their owner ends.
 *
 * Needs `npm run build` and the browsers themselves:
 * `node dist/cli.js install firefox`, and the same with `webkit`.
 */
import * as dgram from "node:dgram";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type TestContext } from "vitest";
import { WebSocketServer } from "ws";

import { BROWSER_NAMES, OTHER_BROWSERS, type BrowserName } from "../../src/core/browser/browser-name.js";
import { launchAndOpenPage, openPageOnBrowser } from "../../src/core/browser/open-page.js";
import { homeCleared, launchOther } from "../../src/core/browser/other-browsers.js";
import { launchWithBrowserAutoInstall } from "../../src/core/browser-install.js";
import { _setResolverForTests } from "../../src/core/net-guard/judge.js";
import { gotoChecked } from "../../src/core/net-guard/navigation.js";
import { policyFromEnv } from "../../src/core/net-guard/policy.js";
import { _setDialForTests } from "../../src/core/net-guard/proxy.js";
import { closeScope, currentNetGuard, runWithNetGuard } from "../../src/core/net-guard/scope.js";
import { act, type ActStep } from "../../src/core/primitives/act.js";
import { see, type SeeResult } from "../../src/core/primitives/see.js";
import { browserSessions } from "../../src/core/session/index.js";
import { buildDefaultRegistry, makeCallToolHandler } from "../../src/mcp/server.js";
import { named, processesUnder, running } from "../helpers/processes.js";
import { startRealServer, waitUntil, type RealServer } from "../helpers/real-server.js";

const POSIX = process.platform !== "win32";
/** CI machines are several times slower than a developer's. */
const SLOW = process.env.CI ? 5 : 1;
/** Looking up what a server started takes seconds on Windows. */
const KILLS = POSIX ? 10 : 4;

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
  // The first text is white on white; the dark box touches it.
  "/faint": `<title>Faint</title><div style="color: #fff">Not to be seen<span style="display: inline-block; width: 20px; height: 10px; background: #000"></span></div><p>Shown</p>`,
  "/denied": `<title>Access Denied</title><h1>Access Denied</h1>You don't have permission to access "http://shop.example/" on this server.<p>Reference #18.2c5f1ab8.1766.3f2a</p>`,
  // The first frame cannot load: Firefox then has a page of its own in it.
  "/frames": `<title>Frames</title><h1>Frames</h1>${['src="http://127.0.0.1:9/"', 'src="/report"', 'srcdoc="<p>Written here</p>"'].map((a) => `<iframe ${a} width="300" height="100"></iframe>`).join("")}
    <x-price><b slot="sum">12</b></x-price><script>document.querySelector("x-price").attachShadow({ mode: "open" }).innerHTML = "<p>From <slot name='sum'></slot> a month</p><button>Buy</button>";</script>`,
  // Goes on while its picture still loads.
  "/leaves": `<title>Leaves</title><img src="/never" alt=""><script>fetch("/never").catch(() => {}); setTimeout(() => { location.href = "/report"; }, 300)</script>`,
  // Goes, once it is there, to an address that never answers.
  "/moves-on": `<title>Moving on</title><h1>Moving on</h1><script>addEventListener("load", () => setTimeout(() => { location.href = "/never"; }, 650))</script>`,
  // Goes for a file, or for nothing, while its picture still loads. The second pair is busy when it is given up, the third has nothing on it yet.
  ...Object.fromEntries(
    ["sales", "none"].flatMap((to) => [
      [`/for-${to}`, `<title>Goes</title><h1>Goes</h1><img src="/never" alt=""><script>setTimeout(() => { location.href = "/${to}"; }, 200)</script><p>Shown</p>`],
      [`/busy-for-${to}`, `<title>Goes</title><h1>Goes</h1><img src="/never" alt=""><script>setTimeout(() => { location.href = "/${to}"; setTimeout(() => { const end = performance.now() + 1700; while (performance.now() < end); }, 300); }, 200)</script><p>Shown</p>`],
      [`/blank-for-${to}`, `<title>Goes</title><script>location.href = "/${to}"</script>`],
    ]),
  ),
  "/logs": `<title>Logs</title><script>const e = new TypeError("not saved"); console.error("saving failed:", e.message); console.error(e); console.error("state", { step: 2 });</script>`,
};
let pageServer: http.Server;
let pageOrigin: string;

beforeAll(async () => {
  pageServer = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://x");
    if (pathname === "/denied") return void res.writeHead(403, { "content-type": "text/html; charset=utf-8" }).end(OWN[pathname]);
    if (OWN[pathname]) return html(res, OWN[pathname]);
    if (pathname === "/never") return;
    if (pathname === "/export.csv") return void res.writeHead(200, { "content-type": "text/csv" }).end("a,b");
    if (pathname === "/sales") return void res.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment; filename=sales.csv" }).end("a,b");
    if (pathname === "/none") return void res.writeHead(204).end();
    const file = path.join(FIXTURES, pathname);
    if (PAGES.includes(pathname.slice(1))) return void res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fs.readFileSync(file));
    res.writeHead(404).end();
  });
  pageOrigin = `http://127.0.0.1:${await listen(pageServer)}`;
});
afterAll(() => close(pageServer));

/**
 * One browser of each kind for the calls that are about a page and not about
 * the start of a browser: every call has a context of its own in it, as it has
 * in the browser it would start. That a call starts one and ends it is tested
 * through the MCP server below.
 */
const started = new Map<BrowserName, Promise<Browser>>();
const start = (name: BrowserName): Promise<Browser> =>
  name === "chromium"
    ? launchWithBrowserAutoInstall((args) => chromium.launch({ headless: true, args }), { headless: true })
    : launchOther(name, { headless: true }, (type, options) => type.launch(options));
const openInStarted: typeof launchAndOpenPage = async ({ browser: name = "chromium", ...cfg }) => {
  if (!started.has(name)) started.set(name, start(name));
  const browser = await started.get(name)!;
  const lent = { newContext: (options) => browser.newContext(options), close: async () => undefined } as Partial<Browser>;
  return openPageOnBrowser(lent as Browser, cfg);
};
afterAll(async () => {
  for (const starting of started.values()) {
    const browser = await starting;
    await browser.close();
    await homeCleared(browser);
  }
});

const handle = makeCallToolHandler(buildDefaultRegistry(), () => undefined, () => null, () => null);
/** Calls a tool as an MCP client does: behind the network guard, and in the sessions of this process. */
const callTool = async (name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> => {
  const reply = (await handle({ method: "tools/call", params: { name, arguments: args } }, {
    signal: new AbortController().signal,
    requestId: 1,
    sendNotification: async () => {},
    sendRequest: async () => ({}) as never,
  } as never)) as { isError?: boolean; content: Array<{ text?: string }> };
  return { isError: reply.isError === true, text: reply.content.map((c) => c.text ?? "").join("\n") };
};

const answers = new Map<string, Map<BrowserName, Promise<unknown>>>();
/**
 * What each of these browsers answers to `what`. They are asked at the same
 * time and only once, because a call mostly waits for a page to be still.
 */
function answersTo<T>(what: string, names: readonly BrowserName[], ask: (name: BrowserName) => Promise<T>): Map<BrowserName, Promise<T>> {
  if (!answers.has(what)) {
    answers.set(what, new Map(names.map((name) => [name, ask(name)])));
    // The case that is about it fails, not the one before it.
    for (const answer of answers.get(what)!.values()) answer.catch(() => undefined);
  }
  return answers.get(what) as Map<BrowserName, Promise<T>>;
}

describe.each(OTHER_BROWSERS)("what is reported of a page in %s", (browser) => {
  /** What this browser and Chromium answer. */
  const withChromium = <T>(what: string, ask: (name: BrowserName) => Promise<T>): Promise<[T, T]> => {
    const all = answersTo(what, BROWSER_NAMES, ask);
    return Promise.all([all.get(browser)!, all.get("chromium")!]);
  };
  const lookAt = (page: string) => (name: BrowserName): Promise<SeeResult> =>
    see({ url: `${pageOrigin}${page}`, browser: name, artifactsRoot: workspace, cache: false, _open: openInStarted });
  const look = (page: string): Promise<SeeResult> => answersTo(page, OTHER_BROWSERS, lookAt(page)).get(browser)!;
  const lookInBoth = (page: string): Promise<[SeeResult, SeeResult]> => withChromium(page, lookAt(page));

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
    // A page can ask for several things at the same moment, which are answered in any order.
    failed: r.diagnostics?.network?.requests.filter((q) => (q.status ?? 0) >= 400).map((q) => `${q.status} ${q.url}`).sort(),
    requests: r.diagnostics?.network?.request_count,
    loading: r.may_still_be_loading,
  });

  const COMPARED = [...PAGES.map((p) => `/${p}`), "/problems", "/faint", "/denied"];
  it.each(COMPARED)("is what Chromium shows: %s", async (page) => {
    // The next page can load meanwhile.
    const next = COMPARED[COMPARED.indexOf(page) + 1];
    if (next) answersTo(next, BROWSER_NAMES, lookAt(next));
    const [ours, chromium] = await lookInBoth(page);
    expect(facts(ours)).toEqual(facts(chromium));
    expect(ours.status).toBe("ok");
    expect(ours.browser).toBe(browser);
    expect(ours.screenshot!.height).toBeGreaterThan(0);
  }, 120_000);

  it("has in it what Chromium reads in frames and shadow roots, and nothing the browser itself put there", async () => {
    const [ours, chromium] = await lookInBoth("/frames");
    expect(ours.dom).toEqual(chromium.dom);
    expect(ours.dom!.text_excerpt).toBe("From 12 a month\n[Frame]\nTotal 42\n[Frame]\nWritten here");
    expect(ours.dom!.summary).toContain("inside 1 frame are not in this summary");
  }, 120_000);

  // Chromium does not answer about such a page at all; the others still do.
  it("is still loading while it is on its way to another address", async () => {
    const r = await look("/moves-on");
    expect(r.error).toBeUndefined();
    expect(r.may_still_be_loading).toBe(true);
  }, 120_000);

  it("has each of its problems once, in the words Chromium has for them", async () => {
    const told = (r: SeeResult): string[] => r.console!.errors.map((e) => `${e.type}: ${e.text}`).sort();
    const [ours, chromium] = await lookInBoth("/problems");
    expect(told(ours)).toEqual(told(chromium));
    expect(ours.console!.errors_count).toBe(4);
  }, 120_000);

  it("has none of the requests of a page that it has left", async () => {
    const r = await look("/leaves");
    expect(r.title).toBe("Report");
    expect(r.console!.errors).toEqual([]);
    expect(r.console!.errors_count).toBe(0);
  }, 60_000);

  it("has what the page logged, with what is in its objects", async () => {
    const { console: seen } = await look("/logs");
    const texts = seen!.errors.map((e) => e.text);
    expect(texts[0]).toBe("saving failed: not saved");
    expect(texts[1]).toMatch(/^TypeError: not saved/);
    expect(texts[2]).toMatch(/^state .*step.*2/);
    expect(texts).toHaveLength(3);
  }, 60_000);

  it("says nothing of how much moved on it, which this browser does not measure", async () => {
    const [{ diagnostics }] = await lookInBoth("/problems");
    expect(diagnostics!.performance!.cls).toBeNull();
    expect(diagnostics!.performance!.load_ms).toBeGreaterThan(0);
  }, 60_000);

  it("comes from steps that do what they do in Chromium, new tabs, dialogs and downloads included", async () => {
    const file = path.join(workspace, "order.txt");
    fs.writeFileSync(file, "one box");
    vi.stubEnv("PIXELCHECK_UPLOAD_DIR", workspace);
    /** Run them on a new page, and show what is on it after each. */
    const run = async (name: BrowserName, steps: ActStep[]): Promise<object> => {
      const r = await act({ url: `${pageOrigin}/steps`, browser: name, steps, artifactsRoot: workspace, _open: openInStarted });
      return { steps: r.steps.map(({ status, output, error, navigated_to }) => ({ status, output, error, navigated_to })), title: r.title, url: r.url_final, text: r.dom?.text_excerpt };
    };
    const each = [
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
    ] as ActStep[][];
    const compare = async (steps: ActStep[]): Promise<void> => {
      const [ours, chromium] = await withChromium(JSON.stringify(steps), (name) => run(name, steps));
      expect(ours, JSON.stringify(steps)).toEqual(chromium);
    };
    for (let i = 0; i < each.length; i += 2) await Promise.all(each.slice(i, i + 2).map(compare));
    vi.unstubAllEnvs();
  }, 300_000);

  it("is the reason in plain words when the page does not open", async () => {
    const free = http.createServer();
    const port = await listen(free);
    await close(free);
    const refused = await see({ url: `http://127.0.0.1:${port}/`, browser, artifactsRoot: workspace, cache: false, _open: openInStarted });
    expect(refused.status).toBe("error");
    expect(refused.error).toContain("nothing accepted the connection");
    expect(refused.error).toContain(`127.0.0.1:${port}`);
    const port1 = await see({ url: "http://127.0.0.1:1/", browser, artifactsRoot: workspace, cache: false, _open: openInStarted });
    expect(port1.error).toContain("the browser refuses to open that port");
  }, 60_000);
});

describe.each(OTHER_BROWSERS)("the network guard in %s", (browser) => {
  /** site.test's address: public as the guard judges it, served from 127.0.0.1. */
  const SITE_ADDRESS = "203.0.113.10";
  /**
   * What gets past the guard in this browser. It is why WebKit opens only
   * local pages and hosts the user names, as site.test is here.
   */
  const GAP = browser === "webkit" ? ["GET /hopped", ...(process.platform === "win32" ? ["GET /video"] : [])] : []; // Windows itself loads WebKit's video.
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
        case "/fetches":
          return html(res, `<title>Fetches</title><h1>Fetches</h1><img src="/slow.png"><script>setTimeout(() => { location.href = "http://${s}/file.csv"; }, 200)</script>`);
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
        case "/transport.js":
          return void res.writeHead(200, { "content-type": "text/javascript" }).end(
            `const transport = () => {
              if (typeof WebTransport === "undefined") return "none";
              new WebTransport("https://127.0.0.1:${udp.address().port}/").ready.catch(() => {});
              return "some";
            };
            if (typeof document === "undefined") postMessage(transport());`,
          );
        case "/asks":
          return html(
            res,
            `<title>Asks</title><h1>Asks</h1><script>
              const ask = (method) => { const x = new XMLHttpRequest(); x.open(method, "/answer", false); x.send(); return x.responseText; };
              document.querySelector("h1").textContent = ask("GET") + ", " + ask("POST");
            </script>`,
          );
        case "/half":
          res.writeHead(200, { "content-type": "text/html" }).write("<title>Half</title><h1>Half</h1>");
          return void setTimeout(() => res.destroy(), 100);
        case "/answer":
          return void res.end(`${req.method} answered`);
        case "/live":
          return html(
            res,
            `<title>Live</title><h1>Live</h1><script>
              const socket = new WebSocket("ws://" + location.host + "/feed");
              socket.onopen = () => socket.send("ping"); socket.onmessage = (e) => { document.querySelector("h1").textContent = "Live: " + e.data; };
            </script><img src="/slow.png">`,
          );
        case "/rtc":
          return html(
            res,
            `<title>RTC</title><h1>RTC</h1><img src="/slow.png"><script src="/transport.js"></script><script>
              const frame = document.createElement("iframe"); frame.srcdoc = "<p>in a frame</p>";
              const dial = (w) => {
                const Peer = w.RTCPeerConnection || w.webkitRTCPeerConnection;
                if (!Peer) return "none";
                const pc = new Peer({ iceServers: [{ urls: "stun:127.0.0.1:${udp.address().port}" }] });
                pc.createDataChannel("x"); pc.createOffer().then((offer) => pc.setLocalDescription(offer));
                return "some";
              };
              const say = (where, found) => { document.title += "; " + where + " " + found; };
              say("page", dial(window)); frame.onload = () => say("frame", dial(frame.contentWindow)); document.body.append(frame);
              say("transport", transport()); new Worker("/transport.js").onmessage = (e) => say("worker", e.data);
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
              for (const method of ["GET", "POST"]) try { const x = new XMLHttpRequest(); x.open(method, "http://${s}/waits", false); x.send(); } catch {}
              fetch("http://${s}/fetch", { mode: "no-cors" }).catch(() => {}); navigator.sendBeacon("http://${s}/beacon", "x");
              try { new WebSocket("ws://${s}/ws"); } catch {} new EventSource("http://${s}/events");
              new Worker("/worker.js"); navigator.serviceWorker?.register("/sw.js").catch(() => {});
            </script>`,
          );
        default:
          return void res.writeHead(404).end();
      }
    });
    const feed = new WebSocketServer({ noServer: true });
    site.on("upgrade", (req, socket, head) =>
      feed.handleUpgrade(req, socket, head, (ws) => ws.on("message", (data) => ws.send(`${req.url} got ${String(data)}`))),
    );
    SITE = await listen(site);
    _setResolverForTests(async (host) => (host === "evil.test" ? ["127.0.0.1"] : host === "site.test" ? [SITE_ADDRESS] : ["93.184.216.34"]));
    _setDialForTests((address) => (address === SITE_ADDRESS ? "127.0.0.1" : address));
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", browser === "webkit" ? "site.test" : "");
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

  const call = (name: string, args: Record<string, unknown>): ReturnType<typeof callTool> => callTool(name, { browser, ...args });

  it("lets nothing on a page reach a port of this machine", async () => {
    const r = await call("see", { url: `http://site.test:${SITE}/` });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("Reaches out");
    expect(secretHits.filter((hit) => !GAP.includes(hit))).toEqual([]);
    expect(r.text).toContain(`- http://127.0.0.1:${SECRET} (this machine (loopback))`);
    expect(r.text).toContain(`- http://evil.test:${SECRET} (`);
  }, 90_000);

  it.concurrent.each(["site.test", "127.0.0.1"])("carries the WebSocket of a page to its own site: %s", async (host) => {
    const r = await call("see", { url: `http://${host}:${SITE}/live` });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("Live: /feed got ping");
  }, 90_000);

  it.concurrent.each(["site.test", "127.0.0.1"])("lets a page wait for an answer of its own site: %s", async (host) => {
    const r = await call("see", { url: `http://${host}:${SITE}/asks` });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("GET answered, POST answered");
  }, 90_000);

  it("does not take half a page for a whole one", async () => {
    const r = await call("see", { url: `http://127.0.0.1:${SITE}/half` });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("the server closed the connection in the middle of the page");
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

  it("says that it refused the file a page went for before it had loaded, not that the page stayed", async () => {
    const url = `http://site.test:${SITE}/fetches`;
    const refused = `Could not open ${url}: PixelCheck's network guard refused http://127.0.0.1:${SECRET} (this machine (loopback)), so there is no page to read.`;
    const [seen, opened, gone] = await Promise.all([
      call("see", { url }),
      call("act", { url, steps: [{ type: "wait", ms: 10 }] }),
      call("act", { url: `http://site.test:${SITE}/asks`, steps: [{ type: "goto", url }] }),
    ]);
    for (const r of [seen, opened, gone]) {
      expect(r.isError, r.text).toBe(true);
      expect(r.text).toContain(refused);
      expect(r.text).not.toMatch(/download|It stayed as it was/);
    }
    expect(secretHits).toEqual([]);
  }, 90_000);

  // WebTransport is only there on a page the browser holds for safe, as one of this machine is.
  it.concurrent.each(["site.test", "127.0.0.1"])("leaves a page no WebRTC or WebTransport, whose UDP would go around it: %s", async (host) => {
    const r = await call("see", { url: `http://${host}:${SITE}/rtc` });
    expect(r.isError, r.text).toBe(false);
    for (const where of ["page", "frame", "transport", "worker"]) expect(r.text).toContain(`; ${where} none`);
    expect(udpHits).toEqual([]);
  }, 90_000);
});

describe.each(OTHER_BROWSERS)("a page in %s whose network guard is not there any more", (browser) => {
  /** What the server was asked for. */
  const asked: string[] = [];
  let server: http.Server;
  let port = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      asked.push(`${req.headers.host} ${req.url}`);
      html(res, "<title>Local</title><h1>Local</h1>");
    });
    server.on("upgrade", (req, socket) => {
      asked.push(`${req.headers.host} ${req.url}`);
      socket.destroy();
    });
    port = await listen(server);
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", HOSTS().join(","));
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await close(server);
  });

  const HOSTS = (): string[] => [`127.0.0.1:${port}`, `localhost:${port}`];
  const go = (page: Page, host: string): Promise<unknown> => page.goto(`http://${host}/page`, { timeout: 5_000 }).catch(() => undefined);
  /** What the page in the tab asks the server for by itself. */
  const ask = (page: Page, host: string): Promise<void> =>
    page.evaluate(async (host) => {
      const ended = (thing: EventTarget, event: string): Promise<void> =>
        new Promise((resolve) => {
          for (const name of [event, "error"]) thing.addEventListener(name, () => resolve());
          setTimeout(resolve, 3_000);
        });
      await fetch(`http://${host}/fetch`, { mode: "no-cors" }).catch(() => undefined);
      await ended(new WebSocket(`ws://${host}/socket`), "open");
      const image = new Image();
      image.src = `http://${host}/image`;
      await ended(image, "load");
    }, host);

  /** Ask for everything through the guard's proxy, which allows it, and again when the proxy is gone. */
  const check = async (page: Page): Promise<void> => {
    asked.length = 0;
    for (const host of HOSTS()) {
      await go(page, host);
      await ask(page, host);
    }
    expect(asked).toEqual(expect.arrayContaining(HOSTS().flatMap((host) => ["page", "fetch", "socket", "image"].map((what) => `${host} /${what}`))));
    await Promise.all(currentNetGuard()!.proxies.map((proxy) => proxy.close()));
    asked.length = 0;
    for (const host of HOSTS()) await ask(page, host);
    for (const host of HOSTS()) await go(page, host);
    // Firefox asks for the icon of a page it could not open.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(asked).toEqual([]);
  };

  it("reaches nothing, rather than going around it", async () => {
    const { scope, result } = runWithNetGuard(policyFromEnv(), async () => {
      const opened = await launchAndOpenPage({
        browser, headless: true, url: `http://127.0.0.1:${port}/`, viewport: { width: 800, height: 600 },
        locale: "en-US", timezone: "UTC", timeoutMs: 30_000, waitFor: "load",
      });
      await check(opened.page).finally(opened.close);
    });
    await result.finally(() => closeScope(scope));
  }, 120_000);

  it("does not in a session either, whose browser gets its proxy when it starts", async () => {
    const sessions = browserSessions();
    try {
      await sessions.run({ name: "guard", tool: "see", options: { browser } }, async ({ page }) => {
        await gotoChecked(page, `http://127.0.0.1:${port}/`);
        await check(page);
      });
    } finally {
      await sessions.close("guard");
    }
  }, 120_000);
});

describe.each(BROWSER_NAMES)("a page that goes elsewhere before it has loaded, and stays, in %s", (browser) => {
  // One test at a time: the first opens five browsers at once. With those of the
  // other tests as well, a page on a slow machine took longer to answer than the
  // two seconds it is given, and was reported, rightly, as perhaps still loading.
  /** Less than the 30 s a screenshot waits for a page that never gets ready, and than the limit of these calls. */
  const LIMIT_MS = 25_000;
  const TIMEOUT_MS = 60_000;
  const STARTED = "The page started a download; PixelCheck did not save the file.";
  const EMPTY = "Before it had loaded, the page went on to an address that answered 204 No Content. It stayed as it was then, so a part of it may be missing.";

  const lookAt = (page: string): Promise<SeeResult> =>
    see({ url: `${pageOrigin}${page}`, browser, timeoutMs: TIMEOUT_MS, artifactsRoot: workspace, cache: false, _open: openInStarted });
  const visit = async (first: string, steps: ActStep[]): Promise<{ title: string; status: string; steps: unknown[]; shown: boolean }> => {
    const r = await act({ url: `${pageOrigin}${first}`, browser, timeoutMs: TIMEOUT_MS, steps, artifactsRoot: workspace, _open: openInStarted });
    return { title: r.title, status: r.status, steps: r.steps.map((s) => s.output ?? s.error), shown: r.screenshot !== null };
  };
  const timed = async <T>(work: Promise<T>): Promise<T> => {
    const began = performance.now();
    const result = await work;
    expect(performance.now() - began).toBeLessThan(LIMIT_MS);
    return result;
  };

  it.each([
    ["for-sales", { downloads: ["sales.csv"], warning: STARTED }],
    ["for-none", { warning: EMPTY }],
  ])("is shown as it is then, at once, with what it went for: /%s", async (page, told) => {
    const [shown, busy, blank, opened, stepped] = await timed(
      Promise.all([
        lookAt(`/${page}`),
        lookAt(`/busy-${page}`),
        lookAt(`/blank-${page}`),
        visit(`/${page}`, [{ type: "scroll", to_bottom: true }]),
        visit("/report", [{ type: "goto", url: `${pageOrigin}/blank-${page}` }]),
      ]),
    );
    // The page with nothing on it can have loaded before it went. Then it is whole, and nothing is said of it.
    const whole = told.warning === EMPTY && blank.warning === undefined;
    const steppedWhole = told.warning === EMPTY && !JSON.stringify(stepped.steps).includes(EMPTY);
    for (const r of [shown, busy, blank]) {
      expect(r).toMatchObject({ status: "ok", title: "Goes", screenshot: {}, ...(r === blank && whole ? {} : told) });
      expect(r.may_still_be_loading).toBeUndefined();
      expect(r.downloads).toEqual("downloads" in told ? told.downloads : undefined);
    }
    for (const r of [shown, busy]) expect(r.dom!.text_excerpt).toContain("Shown");
    expect(blank.page_problem?.kind).toBe("blank");
    expect(opened).toEqual({ title: "Goes", status: "ok", steps: [told], shown: true });
    expect(stepped).toEqual({ title: "Goes", status: "ok", steps: [{ url: `${pageOrigin}/blank-${page}`, ...(steppedWhole ? {} : told) }], shown: true });
  }, 90_000);

  it("is there for the next calls of a session, and so is a page before an address that has none", async () => {
    const session = `stays-${browser}`;
    const origin = pageOrigin.replace("127.0.0.1", "localhost");
    try {
      const steps = async (): Promise<void> => {
        expect((await callTool("see", { session, browser, url: `${origin}/for-none`, timeout_ms: TIMEOUT_MS })).text).toContain(EMPTY);
        const none = await callTool("see", { session, url: `${origin}/none` });
        expect(none.isError).toBe(true);
        expect(none.text).toContain(`${origin}/none answered 204 No Content, so it has no page to show.`);
        expect(none.text).not.toMatch(/timeout_ms|Retry/);
        for (const wait of [{}, { wait_for: "load" }]) {
          const next = await callTool("see", { session, timeout_ms: TIMEOUT_MS, ...wait });
          expect(next.isError, next.text).toBe(false);
          expect(next.text).toContain("Shown");
          // What happened is told once.
          expect(next.text).not.toMatch(/may_still_be_loading|"warning"/);
        }
        // The next page is waited for as any other.
        const other = await callTool("see", { session, url: `${origin}/report` });
        expect(other.isError, other.text).toBe(false);
        expect(other.text).toContain(`${origin}/report`);
      };
      await timed(steps());
    } finally {
      await callTool("session", { action: "close", session });
    }
  }, 120_000);
});

describe("the pages WebKit opens behind the network guard", () => {
  const ADDRESS = "203.0.113.20";
  /** What was asked of other.test. */
  const hits: string[] = [];
  let site: http.Server;
  let other = "";
  let origin = "";

  beforeAll(async () => {
    site = http.createServer((req, res) => {
      if (req.headers.host?.startsWith("other.test")) {
        hits.push(`${req.method} ${req.url}`);
        return req.url === "/pixel.png" ? void res.writeHead(404).end() : html(res, "<title>Elsewhere</title><h1>Elsewhere</h1>");
      }
      const { pathname, search } = new URL(req.url ?? "/", "http://x");
      if (pathname === "/leaves") return void res.writeHead(302, { location: `${other}/after-a-redirect` }).end();
      html(
        res,
        `<title>Local</title><h1>Local</h1><p>Shown</p><img src="${other}/pixel.png" alt=""><a id="link" href="${other}/link">Link</a><a id="tab" href="${other}/tab" target="_blank">Tab</a>` +
          `<a id="hop" href="/leaves">Hop</a><a id="hop-tab" href="/leaves" target="_blank">Hop in a tab</a><a id="near" href="/near" target="_blank">Near</a>` +
          `<form action="${other}/form" method="post"><button id="form">Send</button></form><button id="script" onclick="location.href = '${other}/script'">Go</button>` +
          (search === "?goes" ? `<script>location.href = "${other}/at-once"</script>` : ""),
      );
    });
    const port = await listen(site);
    origin = `http://localhost:${port}`;
    other = `http://other.test:${port}`;
    _setResolverForTests(async (host) => (host === "other.test" ? [ADDRESS] : ["93.184.216.34"]));
    _setDialForTests((address) => (address === ADDRESS ? "127.0.0.1" : address));
    vi.stubEnv("PIXELCHECK_ALLOW_HOSTS", "");
    vi.stubEnv("PIXELCHECK_ALLOW_PRIVATE", "");
  });
  afterAll(async () => {
    _setResolverForTests(null);
    _setDialForTests(null);
    vi.unstubAllEnvs();
    await close(site);
  });
  beforeEach(() => void (hits.length = 0));

  /** What was asked of the other site for a tab: what a page loads from there is not limited. */
  const visits = (): string[] => hits.filter((hit) => !hit.endsWith("/pixel.png"));

  it("are no others: such an address is refused before there is a browser", async () => {
    const empty = fs.mkdtempSync(path.join(workspace, "browsers-"));
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", empty);
    try {
      for (const args of [{}, { session: "shop" }]) {
        const r = await callTool("see", { url: `${other}/`, browser: "webkit", ...args });
        expect(r.isError).toBe(true);
        // Not that WebKit is missing, as an attempt to start it would say.
        expect(r.text).toMatch(/^see failed: WebKit opens only pages on localhost and on hosts in PIXELCHECK_ALLOW_HOSTS/);
      }
      expect((await callTool("see", { url: `${origin}/`, browser: "webkit" })).text).toContain("WebKit is not installed");
    } finally {
      vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", undefined);
    }
    expect(hits).toEqual([]);
  }, 60_000);

  it("stay the ones in its tabs, wherever a page sends them", async () => {
    // This one goes before it has loaded, which it then never does: the call does not wait until its time is up.
    const goes = async (): Promise<void> => {
      const limit = 20_000 * SLOW;
      const began = performance.now();
      const r = await callTool("see", { url: `${origin}/?goes`, browser: "webkit", timeout_ms: limit });
      expect(r.isError, r.text).toBe(true);
      // On Linux and Windows the page does load first, and is there when it is stopped.
      expect([`Could not open ${origin}/?goes: it led to ${other}, which WebKit does not open`, `The page tried to go to ${other}, which WebKit does not open, and was stopped.`].filter((said) => r.text.includes(said))).toHaveLength(1);
      expect(performance.now() - began).toBeLessThan(limit);
    };
    const others = async (): Promise<void> => {
      for (const id of ["link", "form", "script"]) {
        const r = await callTool("act", { url: `${origin}/`, browser: "webkit", steps: [{ type: "click", selector: `#${id}` }, { type: "wait", ms: 300 }] });
        expect(r.isError, `${id}: ${r.text}`).toBe(true);
        expect(r.text).toMatch(new RegExp(`The page tried to go to ${other}, which WebKit does not open, and was stopped`));
      }
      const direct = await callTool("act", { url: `${origin}/`, browser: "webkit", steps: [{ type: "goto", url: `${other}/goto` }] });
      expect(direct.isError).toBe(true);
      expect(direct.text).toContain("WebKit opens only pages on localhost");
    };
    await Promise.all([goes(), others()]);
    expect(visits()).toEqual([]);
    // The page's own image is not a page.
    expect(hits).toContain("GET /pixel.png");
  }, 120_000);

  it("are left again when a redirect led there, about which WebKit does not ask", async () => {
    const r = await callTool("see", { url: `${origin}/leaves`, browser: "webkit" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`The page went to ${other}, which WebKit does not open, and was closed`);
    expect(r.text).not.toContain("Elsewhere");
  }, 60_000);

  it("are the ones in new tabs too; the reply says which was stopped", async () => {
    const stopped = async (): Promise<void> => {
      const tab = await callTool("act", { url: `${origin}/`, browser: "webkit", steps: [{ type: "click", selector: "#tab" }, { type: "wait", ms: 500 }, { type: "tab", do: "list" }] });
      expect(tab.isError, tab.text).toBe(false);
      expect(tab.text).toContain(`site_refused: A page tried to go to a site that WebKit does not open, and was stopped: ${other}, in a new tab.`);
      expect(visits()).toEqual([]);
      const hop = await callTool("act", { url: `${origin}/`, browser: "webkit", steps: [{ type: "click", selector: "#hop-tab" }, { type: "wait", ms: 500 }, { type: "tab", do: "list" }] });
      expect(hop.isError, hop.text).toBe(false);
      expect(hop.text).toContain(`site_refused: A page went to a site that WebKit does not open, and was closed again: ${other}, in a new tab.`);
      expect(hop.text).not.toContain("Elsewhere");
    };
    const fromNewTab = async (): Promise<void> => {
      const near = await callTool("act", { url: `${origin}/`, browser: "webkit", steps: [{ type: "click", selector: "#near" }, { type: "tab", do: "switch", index: 1 }, { type: "click", selector: "#script" }] });
      expect(near.isError).toBe(true);
      expect(near.text).toContain("which WebKit does not open");
    };
    await Promise.all([stopped(), fromNewTab()]);
  }, 120_000);

  it("are the same for as long as a session is open, which goes on after a stop", async () => {
    try {
      expect((await callTool("see", { session: "wk", url: `${origin}/`, browser: "webkit" })).isError).toBe(false);
      const away = await callTool("see", { session: "wk", url: `${other}/next` });
      expect(away.isError).toBe(true);
      expect(away.text).toContain("WebKit opens only pages on localhost");
      const tab = await callTool("act", { session: "wk", steps: [{ type: "click", selector: "#tab" }, { type: "wait", ms: 500 }] });
      expect(tab.isError, tab.text).toBe(false);
      expect(tab.text).toContain("site_refused: A page tried to go to a site that WebKit does not open");
      const hop = await callTool("act", { session: "wk", steps: [{ type: "click", selector: "#hop" }, { type: "wait", ms: 500 }] });
      expect(hop.isError).toBe(true);
      expect(hop.text).toContain("The tab is empty now.");
      const on = await callTool("see", { session: "wk", url: `${origin}/near` });
      expect(on.isError, on.text).toBe(false);
      expect(visits()).toEqual(["GET /after-a-redirect"]);
    } finally {
      await callTool("session", { action: "close", session: "wk" });
    }
  }, 120_000);
});

describe.each(OTHER_BROWSERS)("%s through the MCP server", (browser) => {
  let site: http.Server;
  let origin: string;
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

  /** The folders of one case. The servers it starts keep their files there, and end with it. */
  const folders = (test: Pick<TestContext, "onTestFinished">) => {
    const home = fs.mkdtempSync(path.join(workspace, "home-"));
    const temp = path.join(home, "tmp");
    fs.mkdirSync(temp);
    const servers: RealServer[] = [];
    test.onTestFinished(async () => void (await Promise.all(servers.map((server) => server.close()))));
    const start = async (env: Record<string, string> = {}): Promise<RealServer> => {
      const server = await startRealServer(path.join(home, "data"), { TMPDIR: temp, TEMP: temp, TMP: temp, ...env });
      servers.push(server);
      return server;
    };
    /** What the browsers of these servers keep in the temp folder. */
    const leftBehind = (): string[] => fs.readdirSync(temp).filter((n) => /^(pixelcheck-|playwright_)/.test(n));
    return { home, start, leftBehind };
  };

  it("is not downloaded when it is missing: the reply says how to install it, within a second", async (test) => {
    const { home, start, leftBehind } = folders(test);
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

  it.concurrent("leaves nothing when a call has ended, whether the page opened or not", async (test) => {
    const { start, leftBehind } = folders(test);
    const s = await start();
    expect((await s.call("see", { url: `${origin}/`, browser })).json).toMatchObject({ status: "ok", browser });
    expect(leftBehind()).toEqual([]);
    expect((await s.call("see", { url: `${origin}/hang`, browser, timeout_ms: 2_000 })).isError).toBe(true);
    // Firefox still wrote its settings a moment after it said it was gone.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(leftBehind()).toEqual([]);
  }, 60_000);

  it.concurrent("stays open in a session, and leaves nothing when that is closed", async (test) => {
    const { start, leftBehind } = folders(test);
    const s = await start();
    // On Windows the server has a console host of its own, which lives as long as it does.
    const own = processesUnder(s.pid);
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
    expect(record.browser?.pid).toBeGreaterThan(0);
    const started = processesUnder(s.pid).filter((pid) => !own.includes(pid));
    expect(started).toContain(record.browser!.pid);
    await s.call("session", { action: "close", session: "shop" });
    await waitUntil(5_000 * SLOW, () => running(started).length === 0, `${browser} to end`).catch((err: Error) => {
      throw new Error(`${err.message}; left: ${named(running(started)).join(", ")}`);
    });
    expect(leftBehind()).toEqual([]);
  }, 120_000);

  it.concurrent("goes on after an address that did not open", async (test) => {
    const { start } = folders(test);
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

  it(`ends when the server is killed, ${KILLS} times out of ${KILLS}, and the next server deletes its files`, async (test) => {
    const { home, start, leftBehind } = folders(test);
    const kill = async (i: number, inCall: boolean): Promise<void> => {
      // Records of its own: a server that starts ends the browsers it finds in the records of a killed one.
      const s = await start({ PIXELCHECK_HOME: path.join(home, `data-${i}`) });
      await s.call("see", { session: "shop", browser, url: `${origin}/`, wait_for: "load" });
      const before = hanging;
      if (inCall) void s.call("see", { browser, url: `${origin}/hang` }).catch(() => undefined);
      if (inCall) await waitUntil(10_000 * SLOW, () => hanging > before, "the second browser to ask for its page");
      const started = processesUnder(s.pid);
      expect(started.length).toBeGreaterThan(1);
      s.kill();
      await waitUntil(5_000 * SLOW, () => running(started).length === 0, `${browser} to end after its server was killed (${i + 1})`);
      await s.close();
    };
    // Two at a time, one of them in the middle of a call as well.
    for (let i = 0; i < KILLS; i += 2) await Promise.all([kill(i, false), kill(i + 1, true)]);
    const next = await start();
    await next.call("list_capabilities", {});
    await vi.waitFor(() => expect(leftBehind()).toEqual([]), { timeout: 20_000 * SLOW, interval: 100 });
  }, 300_000 * SLOW);
});
