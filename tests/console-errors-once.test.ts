/**
 * Each console problem is counted once, in the order Chromium reports it.
 *
 * A failed request reached `console.errors` two or three times: as the
 * failed request, as the console message "Failed to load resource", and,
 * when the CORS policy blocked it, as the CORS explanation. A request that
 * a navigation cancelled on the page being left was reported on the page
 * that replaced it. A failed `console.assert` was not collected at all.
 * And over MCP, an error a script or frame of another site wrote was
 * fenced with the page's origin, not its own.
 *
 * The events below are fired in the order a real Chromium fires them
 * (tests/integration/console-errors-once.test.ts drives a real one).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Page } from "playwright";

import { recordConsoleErrors } from "../src/core/browser/open-page.js";
import { consoleErrorCount } from "../src/core/console-errors.js";
import { Recorder } from "../src/core/recorder.js";
import { markPageText } from "../src/mcp/page-text.js";

type Handler = (arg: unknown) => void;

function fakePage(): { page: Page; fire: (event: string, arg: unknown) => void } {
  const handlers = new Map<string, Handler[]>();
  const page = {
    on(event: string, cb: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), cb]);
      return page;
    },
  } as unknown as Page;
  return { page, fire: (event, arg) => (handlers.get(event) ?? []).forEach((cb) => cb(arg)) };
}

interface FakeFrame {
  parentFrame(): FakeFrame | null;
}

function frame(parent: FakeFrame | null = null): FakeFrame {
  return { parentFrame: () => parent };
}

interface FakeRequest {
  url(): string;
  frame(): FakeFrame;
  isNavigationRequest(): boolean;
  redirectedFrom(): FakeRequest | null;
  failure(): { errorText: string };
}

function request(
  url: string,
  from: FakeFrame,
  opts: { navigation?: boolean; errorText?: string; redirectedFrom?: FakeRequest } = {},
): FakeRequest {
  return {
    url: () => url,
    frame: () => from,
    isNavigationRequest: () => opts.navigation ?? false,
    redirectedFrom: () => opts.redirectedFrom ?? null,
    failure: () => ({ errorText: opts.errorText ?? "net::ERR_ABORTED" }),
  };
}

/** A response with `status` to `req`, as Playwright reports it before the request finishes or fails. */
function response(req: FakeRequest, status: number) {
  return { status: () => status, request: () => req };
}

function consoleMessage(text: string, url: string, type = "error") {
  return { type: () => type, text: () => text, location: () => ({ url }) };
}

const PAGE = "http://127.0.0.1:47831";
const OTHER = "http://127.0.0.1:47832";
const NOT_FOUND = "Failed to load resource: the server responded with a status of 404 (Not Found)";

describe("a failed request", () => {
  it("is counted once when a script answers 404: the console message, then the failed request", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const script = request(`${PAGE}/missing.js`, main);
    fire("request", script);
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/missing.js`));
    fire("requestfailed", script);
    expect(list).toEqual([expect.objectContaining({ type: "console", text: NOT_FOUND, location: `${PAGE}/missing.js` })]);
    expect(consoleErrorCount(list)).toBe(1);
  });

  it("is counted once when an address refuses the connection: the failed request, then the console message", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const image = request("http://127.0.0.1:9/x.png", frame(), { errorText: "net::ERR_CONNECTION_REFUSED" });
    fire("request", image);
    fire("requestfailed", image);
    fire("console", consoleMessage("Failed to load resource: net::ERR_CONNECTION_REFUSED", "http://127.0.0.1:9/x.png"));
    expect(list.map((e) => [e.type, e.text])).toEqual([
      ["requestfailed", "net::ERR_CONNECTION_REFUSED http://127.0.0.1:9/x.png"],
    ]);
    expect(consoleErrorCount(list)).toBe(1);
  });

  it("is counted once when the CORS policy blocked it, and keeps the explanation", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const cors =
      `Access to fetch at '${OTHER}/data' from origin '${PAGE}' has been blocked by CORS policy: ` +
      "No 'Access-Control-Allow-Origin' header is present on the requested resource.";
    const fetch = request(`${OTHER}/data`, frame(), { errorText: "net::ERR_FAILED" });
    fire("request", fetch);
    fire("console", consoleMessage(cors, `${PAGE}/cors.html`));
    fire("requestfailed", fetch);
    fire("console", consoleMessage("Failed to load resource: net::ERR_FAILED", `${OTHER}/data`));
    expect(list.map((e) => e.text)).toEqual([cors]);
    expect(consoleErrorCount(list)).toBe(1);
  });

  it("is counted each time it fails again, whatever the order of the reports", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const first = request(`${PAGE}/missing.js`, main);
    const second = request(`${PAGE}/missing.js`, main);
    fire("request", first);
    fire("request", second);
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/missing.js`));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/missing.js`));
    fire("requestfailed", first);
    fire("requestfailed", second);
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/missing.js`));
    fire("requestfailed", request(`${PAGE}/missing.js`, main));
    expect(consoleErrorCount(list)).toBe(3);
  });

  it("is counted each time when only the console reports it (a fetch that answers 404)", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/m.json`));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/m.json`));
    expect(consoleErrorCount(list)).toBe(2);
  });

  it("is not merged with a console error the page wrote about the same address", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    fire("console", consoleMessage(`Failed to load ${PAGE}/data.json`, `${PAGE}/data.json`));
    fire("requestfailed", request(`${PAGE}/data.json`, frame(), { errorText: "net::ERR_FAILED" }));
    expect(list.map((e) => e.type)).toEqual(["console", "requestfailed"]);
    expect(consoleErrorCount(list)).toBe(2);
  });
});

describe("a request a navigation cancelled", () => {
  it("is not counted on the page that replaced its own", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    fire("request", request(`${PAGE}/leave.html`, main, { navigation: true }));
    const image = request(`${PAGE}/px.png`, main);
    fire("request", image);
    // Chromium cancels the image before Playwright reports the commit.
    fire("request", request(`${PAGE}/final.html`, main, { navigation: true }));
    fire("requestfailed", image);
    expect(list).toEqual([]);
    expect(consoleErrorCount(list)).toBe(0);
  });

  it("is not counted when the page holding its frame navigated", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const child = frame(main);
    const image = request(`${OTHER}/ad.png`, child);
    fire("request", image);
    fire("request", request(`${PAGE}/final.html`, main, { navigation: true }));
    fire("requestfailed", image);
    expect(consoleErrorCount(list)).toBe(0);
  });

  it("is not counted when it was a navigation a later one replaced", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const first = request(`${PAGE}/a.html`, main, { navigation: true });
    fire("request", first);
    fire("request", request(`${PAGE}/b.html`, main, { navigation: true }));
    fire("requestfailed", first);
    expect(consoleErrorCount(list)).toBe(0);
  });

  it("leaves a failure of the same address on the new page counted", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const old = request(`${PAGE}/px.png`, main);
    fire("request", old);
    fire("request", request(`${PAGE}/final.html`, main, { navigation: true }));
    fire("requestfailed", old);
    fire("request", request(`${PAGE}/px.png`, main));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/px.png`));
    expect(list.map((e) => e.text)).toEqual([NOT_FOUND]);
    expect(consoleErrorCount(list)).toBe(1);
  });

  it("is still counted when no navigation happened, or when it failed another way", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const aborted = request(`${PAGE}/stream`, main);
    const refused = request("http://127.0.0.1:9/x.png", main, { errorText: "net::ERR_CONNECTION_REFUSED" });
    fire("request", aborted);
    fire("request", refused);
    fire("requestfailed", aborted);
    fire("request", request(`${PAGE}/final.html`, main, { navigation: true }));
    fire("requestfailed", refused);
    expect(list.map((e) => e.text)).toEqual([
      `net::ERR_ABORTED ${PAGE}/stream`,
      "net::ERR_CONNECTION_REFUSED http://127.0.0.1:9/x.png",
    ]);
  });

  it("is counted when its frame cannot be read (a service worker's request)", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const fromWorker = {
      ...request(`${PAGE}/sw-data`, frame()),
      frame: () => {
        throw new Error("Service Worker requests do not have an associated frame.");
      },
    };
    fire("request", fromWorker);
    fire("request", request(`${PAGE}/final.html`, frame(), { navigation: true }));
    fire("requestfailed", fromWorker);
    expect(consoleErrorCount(list)).toBe(1);
  });
});

describe("a later failure of the same address", () => {
  // A fetch, an XHR or an image that answers 404 gets only the console
  // message and then finishes; a cancelled request gets only the failed
  // request. Neither may take the other's place.

  it("is counted when the address answered 404 to a fetch before, and the later request was cancelled", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const first = request(`${PAGE}/api`, main);
    fire("request", first);
    fire("response", response(first, 404));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/api`));
    fire("requestfinished", first);
    const second = request(`${PAGE}/api`, main);
    fire("request", second);
    fire("requestfailed", second);
    expect(list.map((e) => e.text)).toEqual([NOT_FOUND, `net::ERR_ABORTED ${PAGE}/api`]);
    expect(consoleErrorCount(list)).toBe(2);
  });

  it("is counted when it was cancelled while the 404 before it was still loading", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const first = request(`${PAGE}/api`, main);
    fire("request", first);
    fire("response", response(first, 404));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/api`));
    const second = request(`${PAGE}/api`, main);
    fire("request", second);
    fire("requestfailed", second);
    fire("requestfinished", first);
    expect(consoleErrorCount(list)).toBe(2);
  });

  it("is counted when it answered 404 after a cancelled request of the address", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const cancelled = request(`${PAGE}/api`, main);
    fire("request", cancelled);
    fire("requestfailed", cancelled);
    const second = request(`${PAGE}/api`, main);
    fire("request", second);
    fire("response", response(second, 404));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/api`));
    fire("requestfinished", second);
    expect(list.map((e) => e.text)).toEqual([`net::ERR_ABORTED ${PAGE}/api`, NOT_FOUND]);
    expect(consoleErrorCount(list)).toBe(2);
  });

  it("is counted when it answered 404 after a navigation to the address failed, which gets no console message", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const child = frame(main);
    const navigation = request(`${PAGE}/flaky`, child, { navigation: true, errorText: "net::ERR_EMPTY_RESPONSE" });
    fire("request", navigation);
    fire("requestfailed", navigation);
    const fetch = request(`${PAGE}/flaky`, main);
    fire("request", fetch);
    fire("response", response(fetch, 404));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/flaky`));
    fire("requestfinished", fetch);
    expect(consoleErrorCount(list)).toBe(2);
  });

  it("still counts a script that answers 404 once, its message and its failure matched by its response", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const scripts = [request(`${PAGE}/missing.js`, main), request(`${PAGE}/missing.js`, main)];
    for (const script of scripts) {
      fire("request", script);
      fire("response", response(script, 404));
    }
    // Another request of the address is cancelled between the reports of the first.
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/missing.js`));
    const cancelled = request(`${PAGE}/missing.js`, main);
    fire("request", cancelled);
    fire("requestfailed", cancelled);
    fire("requestfailed", scripts[0]);
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/missing.js`));
    fire("requestfailed", scripts[1]);
    expect(list.map((e) => e.text)).toEqual([NOT_FOUND, `net::ERR_ABORTED ${PAGE}/missing.js`]);
    expect(consoleErrorCount(list)).toBe(3);
  });

  it("is counted when the reports name another network error than the open failure's", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    // A navigation failure gets no console message, so its failure stays open.
    const navigation = request("http://127.0.0.1:9/x", frame(main), { navigation: true, errorText: "net::ERR_CONNECTION_REFUSED" });
    fire("request", navigation);
    fire("requestfailed", navigation);
    const cors =
      "Access to fetch at 'http://127.0.0.1:9/x' from origin 'http://127.0.0.1:47831' has been blocked by CORS policy: " +
      "No 'Access-Control-Allow-Origin' header is present on the requested resource.";
    const blocked = request("http://127.0.0.1:9/x", main, { errorText: "net::ERR_FAILED" });
    fire("request", blocked);
    fire("console", consoleMessage(cors, `${PAGE}/page.html`));
    fire("requestfailed", blocked);
    fire("console", consoleMessage("Failed to load resource: net::ERR_FAILED", "http://127.0.0.1:9/x"));
    expect(list.map((e) => e.text)).toEqual(["net::ERR_CONNECTION_REFUSED http://127.0.0.1:9/x", cors]);
    expect(consoleErrorCount(list)).toBe(2);
  });

  it("is counted when it was cancelled after a 404 message that came once its request had finished", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const first = request(`${PAGE}/api`, main);
    fire("request", first);
    fire("response", response(first, 404));
    fire("requestfinished", first);
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/api`));
    const second = request(`${PAGE}/api`, main);
    fire("request", second);
    fire("requestfailed", second);
    expect(list.map((e) => e.text)).toEqual([NOT_FOUND, `net::ERR_ABORTED ${PAGE}/api`]);
    expect(consoleErrorCount(list)).toBe(2);
  });

  it("is counted when it was cancelled after a message the page wrote that reads like a 404", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/app.js`));
    const later = request(`${PAGE}/app.js`, main);
    fire("request", later);
    fire("requestfailed", later);
    expect(list.map((e) => e.text)).toEqual([NOT_FOUND, `net::ERR_ABORTED ${PAGE}/app.js`]);
    expect(consoleErrorCount(list)).toBe(2);
  });
});

describe("a request still loading when a navigation did not replace its document", () => {
  // Chromium fails such a navigation request with net::ERR_ABORTED and
  // keeps the document: the requests on it go on.

  function heldThenNavigated(navigations: Array<{ url: string; errorText?: string; finished?: boolean }>) {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    fire("request", request(`${PAGE}/page.html`, main, { navigation: true }));
    const held = request(`${PAGE}/held`, main);
    fire("request", held);
    let previous: FakeRequest | undefined;
    for (const n of navigations) {
      const nav = request(`${PAGE}${n.url}`, main, { navigation: true, redirectedFrom: previous, errorText: n.errorText });
      fire("request", nav);
      fire(n.finished ? "requestfinished" : "requestfailed", nav);
      previous = nav;
    }
    // The page gives up on its own request later.
    fire("requestfailed", held);
    return list;
  }

  it("is counted after a download", () => {
    const list = heldThenNavigated([{ url: "/report.pdf" }]);
    expect(list.map((e) => e.text)).toContain(`net::ERR_ABORTED ${PAGE}/held`);
  });

  it("is counted after a 204 or 205 response", () => {
    const list = heldThenNavigated([{ url: "/no-content" }]);
    expect(list.map((e) => e.text)).toContain(`net::ERR_ABORTED ${PAGE}/held`);
  });

  it("is counted after a redirect to a download", () => {
    const list = heldThenNavigated([{ url: "/get?id=1", finished: true }, { url: "/report.pdf" }]);
    expect(list.map((e) => e.text)).toContain(`net::ERR_ABORTED ${PAGE}/held`);
  });

  it("is counted in a frame whose navigation started a download", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const child = frame(main);
    const held = request(`${PAGE}/held`, child);
    fire("request", held);
    const download = request(`${PAGE}/report.pdf`, child, { navigation: true });
    fire("request", download);
    fire("requestfailed", download);
    fire("requestfailed", held);
    expect(list.map((e) => e.text)).toContain(`net::ERR_ABORTED ${PAGE}/held`);
  });

  it("is still dropped when a later navigation replaced the one that did not", () => {
    const list = heldThenNavigated([{ url: "/report.pdf" }, { url: "/final.html", finished: true }]);
    expect(list.map((e) => e.text)).not.toContain(`net::ERR_ABORTED ${PAGE}/held`);
  });

  it("is still dropped when the navigation failed another way, which shows an error page", () => {
    const list = heldThenNavigated([{ url: "/down", errorText: "net::ERR_CONNECTION_REFUSED" }]);
    expect(list.map((e) => e.text)).not.toContain(`net::ERR_ABORTED ${PAGE}/held`);
  });

  it("is still dropped when a navigation replaced by another was the one that did not", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    const main = frame();
    const held = request(`${PAGE}/held`, main);
    fire("request", held);
    const first = request(`${PAGE}/a.html`, main, { navigation: true });
    fire("request", first);
    fire("request", request(`${PAGE}/b.html`, main, { navigation: true }));
    fire("requestfailed", first);
    fire("requestfailed", held);
    expect(list.map((e) => e.text)).not.toContain(`net::ERR_ABORTED ${PAGE}/held`);
  });
});

describe("console messages", () => {
  it("collect a failed console.assert, as DevTools shows it", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    fire("console", consoleMessage("math broke 42", `${PAGE}/assert.html`, "assert"));
    expect(list).toEqual([
      expect.objectContaining({ type: "console", text: "Assertion failed: math broke 42", location: `${PAGE}/assert.html` }),
    ]);
    expect(consoleErrorCount(list)).toBe(1);
  });

  it("count an error the page logs three times three times", () => {
    const { page, fire } = fakePage();
    const list = recordConsoleErrors(page);
    for (let i = 0; i < 3; i++) fire("console", consoleMessage("same", `${PAGE}/repeat.html`));
    expect(list.map((e) => e.text)).toEqual(["same"]);
    expect(consoleErrorCount(list)).toBe(3);
  });
});

describe("the audit recorder", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it("counts each problem once too, also across a step's drain", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-once-"));
    dirs.push(dir);
    const { page, fire } = fakePage();
    const r = new Recorder(page, dir);
    const main = frame();
    const script = request(`${PAGE}/missing.js`, main);
    fire("request", script);
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/missing.js`));
    fire("console", consoleMessage("math broke", `${PAGE}/`, "assert"));
    expect(r.drainConsoleErrors().map((e) => e.text)).toEqual([NOT_FOUND, "Assertion failed: math broke"]);
    fire("requestfailed", script);
    const image = request(`${PAGE}/px.png`, main);
    fire("request", image);
    fire("request", request(`${PAGE}/next.html`, main, { navigation: true }));
    fire("requestfailed", image);
    expect(r.drainConsoleErrors()).toEqual([]);
  });

  it("counts a later failure of an address after a step drained the 404 before it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "console-once-"));
    dirs.push(dir);
    const { page, fire } = fakePage();
    const r = new Recorder(page, dir);
    const main = frame();
    const fetch = request(`${PAGE}/api`, main);
    fire("request", fetch);
    fire("response", response(fetch, 404));
    fire("console", consoleMessage(NOT_FOUND, `${PAGE}/api`));
    fire("requestfinished", fetch);
    expect(r.drainConsoleErrors().map((e) => e.text)).toEqual([NOT_FOUND]);
    const cancelled = request(`${PAGE}/api`, main);
    fire("request", cancelled);
    fire("requestfailed", cancelled);
    expect(r.drainConsoleErrors().map((e) => e.text)).toEqual([`net::ERR_ABORTED ${PAGE}/api`]);
  });
});

describe("over MCP, each console entry is fenced with its own origin", () => {
  const FENCE = /^<<<UNTRUSTED:[0-9a-f]{8} from ([^>]+)>>>[\s\S]*<<<END:[0-9a-f]{8}>>>$/;
  const originOf = (text: unknown): string | undefined => FENCE.exec(String(text))?.[1];

  type Entry = { type: string; text: unknown; location?: unknown };

  function marked(errors: Entry[]): Entry[] {
    const result = markPageText({
      url_final: `${PAGE}/page.html`,
      title: "Page",
      console: { errors_count: errors.length, errors: errors.map((e) => ({ timestamp: "t", ...e })) },
    });
    return result.console.errors;
  }

  it("names the script or frame of another site that logged the message", () => {
    const [script, iframe, own] = marked([
      { type: "console", text: "third-party says hi", location: `${OTHER}/third.js` },
      { type: "console", text: "from frame", location: `${OTHER}/frame.html` },
      { type: "console", text: "from the page", location: `${PAGE}/page.html` },
    ]);
    expect([originOf(script!.text), originOf(script!.location)]).toEqual([OTHER, OTHER]);
    expect(originOf(iframe!.text)).toBe(OTHER);
    expect(originOf(own!.text)).toBe(PAGE);
  });

  it("names the first script in an uncaught error's stack, not an address in its message", () => {
    const [third, own] = marked([
      {
        type: "pageerror",
        text: "third boom",
        location: `Uncaught Error: third boom\n    at <anonymous> (${OTHER}/third.js:1:61)`,
      },
      {
        type: "pageerror",
        text: `could not reach ${OTHER}/api`,
        location: `Error: could not reach ${OTHER}/api\n    at Array.forEach (<anonymous>)\n    at load (${PAGE}/app.js:3:9)`,
      },
    ]);
    expect([originOf(third!.text), originOf(third!.location)]).toEqual([OTHER, OTHER]);
    expect(originOf(own!.text)).toBe(PAGE);
  });

  it("names a failed request's address", () => {
    const [failed] = marked([{ type: "requestfailed", text: `net::ERR_CONNECTION_REFUSED ${OTHER}/x.png` }]);
    expect(originOf(failed!.text)).toBe(OTHER);
  });

  it("names the page when the entry names no address", () => {
    const entries = marked([
      { type: "console", text: "no location" },
      { type: "console", text: "empty location", location: "" },
      { type: "pageerror", text: "no frames", location: "Error: no frames" },
      { type: "requestfailed", text: "unknown" },
    ]);
    expect(entries.map((e) => originOf(e.text))).toEqual([PAGE, PAGE, PAGE, PAGE]);
  });
});
