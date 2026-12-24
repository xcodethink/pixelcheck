/**
 * With a real Chromium, `see` counts each console problem once.
 *
 * Chromium reports one failed request two or three times (the failed
 * request, "Failed to load resource", and the CORS explanation), cancels
 * the requests of a page it navigates away from, and reports a failed
 * `console.assert` as its own message type. `errors_count` counted the
 * first, reported the second on the page that replaced it, and missed the
 * third. Over MCP, an error another site's script or frame wrote was fenced
 * with the page's origin. Pages are served from 127.0.0.1 on two ports, so
 * they are two origins.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { see } from "../../src/core/primitives/see.js";
import type { ConsoleError } from "../../src/core/types.js";
import { markPageText } from "../../src/mcp/page-text.js";

let workspace: string;
const servers: http.Server[] = [];
const timers: NodeJS.Timeout[] = [];
let page: string;
let other: string;
let closedPort: number;

async function listen(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function html(res: http.ServerResponse, body: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(`<!doctype html><html><head><title>t</title></head><body>${body}</body></html>`);
}

beforeAll(async () => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), "console-once-"));
  // A port nothing listens on: a request to it is refused.
  const probe = http.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  closedPort = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  // Another site: answers without CORS headers, and writes errors of its own.
  other = await listen((req, res) => {
    if (req.url === "/data") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    } else if (req.url === "/frame") {
      html(res, `<script>console.error("written by the frame"); setTimeout(() => { throw new Error("thrown by the frame"); }, 0);</script>`);
    } else if (req.url === "/third.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(`console.error("written by the script"); setTimeout(() => { throw new Error("thrown by the script"); }, 0);`);
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  const hits = new Map<string, number>();
  /** Answers after `ms`, if the page has not given up on the request by then. */
  const answerLater = (res: http.ServerResponse, ms: number) =>
    timers.push(
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }, ms),
    );
  /** A page whose script fetches, waits, and fetches again with an AbortController. */
  const fetchAgain = (first: string, then: string) =>
    `<script>
  const fetchHeld = (url) => { const c = new AbortController(); fetch(url, { signal: c.signal }).catch(() => {}); return c; };
  ${first}
  setTimeout(() => { ${then} }, 300);
</script>`;
  /** A page that holds a request open, navigates to `to` after 100 ms, and gives up on the request after 800 ms. */
  const holdThenNavigate = (held: string, to: string) =>
    `<script>
  const c = new AbortController();
  fetch(${JSON.stringify(held)}, { signal: c.signal }).catch(() => {});
  setTimeout(() => { location.href = ${JSON.stringify(to)}; }, 100);
  setTimeout(() => c.abort(), 800);
</script>`;

  page = await listen((req, res) => {
    const hit = (hits.get(req.url!) ?? 0) + 1;
    hits.set(req.url!, hit);
    switch (req.url) {
      case "/again-404-then-cancelled":
        return html(res, fetchAgain(`fetch("/api-a").catch(() => {});`, `const c = fetchHeld("/api-a"); setTimeout(() => c.abort(), 200);`));
      case "/api-a":
        if (hit === 1) {
          res.writeHead(404, { "content-type": "text/plain" });
          return res.end("not found");
        }
        return answerLater(res, 5_000);
      case "/again-cancelled-then-404":
        return html(res, fetchAgain(`const c = fetchHeld("/api-b"); setTimeout(() => c.abort(), 200);`, `fetch("/api-b").catch(() => {});`));
      case "/api-b":
        if (hit === 1) return answerLater(res, 5_000);
        res.writeHead(404, { "content-type": "text/plain" });
        return res.end("not found");
      case "/again-while-404-loads":
        return html(res, fetchAgain(`fetch("/api-c").catch(() => {});`, `const c = fetchHeld("/api-c"); setTimeout(() => c.abort(), 200);`));
      case "/api-c":
        if (hit === 1) {
          // The 404's body takes 1.5 s, so the request is still loading when the second is cancelled.
          res.writeHead(404, { "content-type": "text/plain" });
          res.write("not ");
          timers.push(setTimeout(() => res.end("found"), 1_500));
          return;
        }
        return answerLater(res, 5_000);
      case "/to-download":
        return html(res, holdThenNavigate("/held-d", "/report.bin"));
      case "/to-no-content":
        return html(res, holdThenNavigate("/held-n", "/no-content"));
      case "/to-redirected-download":
        return html(res, holdThenNavigate("/held-r", "/get-report"));
      case "/held-d":
      case "/held-n":
      case "/held-r":
        return answerLater(res, 5_000);
      case "/report.bin":
        res.writeHead(200, { "content-type": "application/octet-stream", "content-disposition": "attachment; filename=report.bin" });
        return res.end("report");
      case "/get-report":
        res.writeHead(302, { location: "/report.bin" });
        return res.end();
      case "/no-content":
        res.writeHead(204);
        return res.end();
      case "/problems":
        // Seven problems: a script that answers 404, an address that refuses
        // the connection, a fetch the CORS policy blocks, a failed assertion,
        // and one error logged three times.
        return html(
          res,
          `<script src="/missing.js"></script>
<img src="http://127.0.0.1:${closedPort}/refused.png" alt="">
<script>
  fetch(${JSON.stringify(`${other}/data`)}).catch(() => {});
  console.assert(1 === 2, "one is not two");
  for (let i = 0; i < 3; i++) console.error("logged three times");
</script>`,
        );
      case "/leave":
        // Leaves after 300 ms, while the image is still loading.
        return html(res, `<img src="/slow.png" alt=""><script>setTimeout(() => { location.href = "/final"; }, 300);</script>`);
      case "/final":
        return html(res, `<p>final</p>`);
      case "/slow.png":
        timers.push(
          setTimeout(() => {
            res.writeHead(200, { "content-type": "image/png" });
            res.end();
          }, 5_000),
        );
        return;
      case "/third-party":
        return html(
          res,
          `<iframe src=${JSON.stringify(`${other}/frame`)}></iframe>
<script src=${JSON.stringify(`${other}/third.js`)}></script>
<script>console.error("written by the page");</script>`,
        );
      default:
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
    }
  });
});

afterAll(async () => {
  for (const t of timers) clearTimeout(t);
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  fs.rmSync(workspace, { recursive: true, force: true });
});

/** The kept entries that mention `needle` in their text or location. */
function naming(errors: ConsoleError[], needle: string): ConsoleError[] {
  return errors.filter((e) => e.text.includes(needle) || (e.location ?? "").includes(needle));
}

describe("see, against a real Chromium", () => {
  it("counts each failed request, assertion and error once", async () => {
    const r = await see({ url: `${page}/problems`, artifactsRoot: workspace, timeoutMs: 20_000 });
    expect(r.status).toBe("ok");
    const errors = r.console!.errors;
    const shown = JSON.stringify(errors, null, 1);
    expect(naming(errors, "/missing.js"), shown).toHaveLength(1);
    expect(naming(errors, `:${closedPort}/refused.png`), shown).toHaveLength(1);
    expect(naming(errors, `${other}/data`), shown).toHaveLength(1);
    expect(naming(errors, `${other}/data`)[0]!.text, shown).toMatch(/blocked by CORS policy/);
    expect(errors.filter((e) => e.text === "Assertion failed: one is not two"), shown).toHaveLength(1);
    expect(errors.filter((e) => e.text === "logged three times"), shown).toHaveLength(1);
    expect(errors, shown).toHaveLength(5);
    expect(r.console!.errors_count, shown).toBe(7);
  }, 60_000);

  it("does not report the requests of a page it navigated away from", async () => {
    const r = await see({ url: `${page}/leave`, artifactsRoot: workspace, timeoutMs: 20_000 });
    expect(r.status).toBe("ok");
    expect(r.url_final).toBe(`${page}/final`);
    expect(r.console!.errors).toEqual([]);
    expect(r.console!.errors_count).toBe(0);
  }, 60_000);

  // A fetch that answers 404 gets only the console message; a cancelled
  // request gets only the failed request. Each is a failure of its own.
  it.each([
    ["a 404, then a cancelled request", "/again-404-then-cancelled", "/api-a"],
    ["a cancelled request, then a 404", "/again-cancelled-then-404", "/api-b"],
    ["a 404 still loading when a second request is cancelled", "/again-while-404-loads", "/api-c"],
  ])("counts two failures of one address: %s", async (_, path, api) => {
    const r = await see({ url: `${page}${path}`, artifactsRoot: workspace, timeoutMs: 20_000 });
    expect(r.status).toBe("ok");
    const errors = r.console!.errors;
    const shown = JSON.stringify(errors, null, 1);
    expect(naming(errors, `${page}${api}`).map((e) => e.type).sort(), shown).toEqual(["console", "requestfailed"]);
    expect(r.console!.errors_count, shown).toBe(2);
  }, 60_000);

  // Chromium fails such a navigation with net::ERR_ABORTED and keeps the
  // page, whose requests go on.
  it.each([
    ["a download", "/to-download", "/held-d"],
    ["a 204 response", "/to-no-content", "/held-n"],
    ["a redirect to a download", "/to-redirected-download", "/held-r"],
  ])("counts a request the page cancels after navigating to %s", async (_, path, held) => {
    const r = await see({ url: `${page}${path}`, artifactsRoot: workspace, timeoutMs: 20_000 });
    expect(r.status).toBe("ok");
    expect(r.url_final).toBe(`${page}${path}`);
    const shown = JSON.stringify(r.console!.errors, null, 1);
    expect(naming(r.console!.errors, held).map((e) => e.text), shown).toEqual([`net::ERR_ABORTED ${page}${held}`]);
  }, 60_000);

  it("fences another site's errors with that site's origin over MCP", async () => {
    const r = await see({ url: `${page}/third-party`, artifactsRoot: workspace, timeoutMs: 20_000 });
    expect(r.status).toBe("ok");
    const byText = new Map(r.console!.errors.map((e, i) => [e.text, i]));
    for (const text of ["written by the frame", "thrown by the frame", "written by the script", "thrown by the script", "written by the page"]) {
      expect(byText.has(text), `${text} in ${JSON.stringify(r.console!.errors)}`).toBe(true);
    }
    const marked = markPageText(r);
    const origin = (text: string): string | undefined => {
      const fenced = marked.console!.errors[byText.get(text)!]!;
      const header = /^<<<UNTRUSTED:[0-9a-f]{8} from ([^>]+)>>>/;
      expect(header.exec(fenced.location ?? "")?.[1]).toBe(header.exec(fenced.text)?.[1]);
      return header.exec(fenced.text)?.[1];
    };
    expect(origin("written by the frame")).toBe(other);
    expect(origin("thrown by the frame")).toBe(other);
    expect(origin("written by the script")).toBe(other);
    expect(origin("thrown by the script")).toBe(other);
    expect(origin("written by the page")).toBe(page);
  }, 60_000);
});
